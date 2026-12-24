import { FeedbackToast } from '../../ui/result-toast.js';
import { OverlayPresence } from '../../ui/overlay-presence.js';
import { t, desktopLanguage } from '../../i18n/locale.js';
import { LoadingLabel } from '../../ui/loading.js';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import {
  githubRepositorySchema,
  ideaScheduleSchema,
  type IdeaGroup,
  type IdeaView,
  type JsonValue,
} from '@hi-harness/contracts';
import { Input } from '@heroui/react/input';
import { UiSelect } from '../../ui/ui-select.js';
import { CreateGoalDialog } from '../goals/goal-page.js';
import { client } from '../../host/chat-client.js';
import { Drawer, Icon, IconButton, type IconName } from '../../ui/components.js';
import { TopicIcon, isTopicIconKind } from '../../ui/topic-icon.js';
import { IdeaPreview, type IdeaActions } from './idea-preview.js';
import { IdeaDrawing } from './idea-drawing.js';
import '../chat/followups.css';

// 优化既有点子图标的展示语义，沿用已发布的插件图标字段。
const ideaIcons: Readonly<Partial<Record<string, IconName>>> = {
  'approvals:shield': 'file-check',
  'todos:check': 'checklist',
  'inspection:clock': 'binoculars',
};

export const ideaGroupOrder = [
  'featured',
  'tracking',
  'sources',
  'suggested',
  'getting-started',
  'projects',
  'daily',
  'more',
] as const;
export type IdeaGroupSection = (typeof ideaGroupOrder)[number];

const ideaGroupTitleKeys: Record<IdeaGroupSection, Parameters<typeof t>[0]> = {
  featured: 'desktop.ideas.featured',
  tracking: 'desktop.ideas.tracking',
  sources: 'desktop.ideas.sources',
  suggested: 'desktop.ideas.groupSuggested',
  'getting-started': 'desktop.ideas.groupGettingStarted',
  projects: 'desktop.ideas.groupProjects',
  daily: 'desktop.ideas.groupDaily',
  more: 'desktop.ideas.groupMore',
};

type GalleryEntry = {
  group: IdeaGroupSection;
  title?: Parameters<typeof t>[0];
  description?: Parameters<typeof t>[0];
};
const gallery: Partial<Record<string, GalleryEntry>> = {
  'daily-plan': {
    group: 'featured',
    title: 'desktop.ideas.dailyPlanTitle',
    description: 'desktop.ideas.dailyPlanCaption',
  },
  projects: {
    group: 'featured',
    title: 'desktop.ideas.projectsTitle',
    description: 'desktop.ideas.projectsCaption',
  },
  'weekly-report': {
    group: 'featured',
    title: 'desktop.ideas.weeklyReportTitle',
    description: 'desktop.ideas.weeklyReportCaption',
  },
  messages: {
    group: 'tracking',
    title: 'desktop.ideas.messagesTitle',
    description: 'desktop.ideas.messagesCaption',
  },
  meetings: {
    group: 'tracking',
    title: 'desktop.ideas.meetingsTitle',
    description: 'desktop.ideas.meetingsCaption',
  },
  'industry-watch': {
    group: 'tracking',
    title: 'desktop.ideas.industryWatchTitle',
    description: 'desktop.ideas.industryWatchCaption',
  },
  deadlines: {
    group: 'tracking',
    title: 'desktop.ideas.deadlinesTitle',
    description: 'desktop.ideas.deadlinesCaption',
  },
  'clean-backlog': {
    group: 'sources',
    title: 'desktop.ideas.cleanBacklogTitle',
    description: 'desktop.ideas.cleanBacklogCaption',
  },
  'sync-memory': {
    group: 'sources',
    title: 'desktop.ideas.syncMemoryTitle',
    description: 'desktop.ideas.syncMemoryCaption',
  },
  'intro-work': {
    group: 'sources',
    title: 'desktop.ideas.introWorkTitle',
    description: 'desktop.ideas.introWorkCaption',
  },
  'connect-apps': {
    group: 'sources',
    title: 'desktop.ideas.connectAppsTitle',
    description: 'desktop.ideas.connectAppsCaption',
  },
  'github-pr-review': { group: 'tracking' },
};
const galleryOrder = Object.keys(gallery);
function galleryEntry(idea: Pick<IdeaView, 'pluginId' | 'id'>) {
  return idea.pluginId === 'hh-ideas' && Object.hasOwn(gallery, idea.id)
    ? gallery[idea.id]
    : undefined;
}
export function compareGalleryIdeas(a: IdeaView, b: IdeaView) {
  const rank = (idea: IdeaView) =>
    galleryEntry(idea) ? galleryOrder.indexOf(idea.id) : galleryOrder.length;
  return rank(a) - rank(b);
}

export function ideaGroupFor(
  idea: Pick<IdeaView, 'group' | 'pluginId' | 'id'>,
  placement: 'ideas' | 'inspiration',
): IdeaGroupSection {
  const entry = placement === 'ideas' && galleryEntry(idea);
  if (entry) return entry.group;
  const group: IdeaGroup | undefined = idea.group;
  return group ?? 'more';
}

export function ideaGroupTitle(group: IdeaGroupSection): string {
  return t(ideaGroupTitleKeys[group]);
}

export function ideaOpensDialog(
  idea: Pick<IdeaView, 'pluginId' | 'form' | 'action' | 'copy'>,
): boolean {
  if (idea.form === 'goal' || idea.form === 'github-pr-review') return true;
  if (idea.action) return false;
  return idea.pluginId !== 'hh-ideas' && Boolean(idea.copy.includes?.length || idea.copy.how);
}

function interpolateAgent(value: string, agentName?: string): string {
  return agentName ? value.replaceAll('{agent}', agentName) : value;
}

function localizedIdea(idea: IdeaView, agentName?: string, inGallery = false) {
  const entry = inGallery ? galleryEntry(idea) : undefined;
  const locale = desktopLanguage();
  const translation = locale !== idea.defaultLocale ? idea.translations?.[locale] : undefined;
  const includes =
    translation?.includes?.length &&
    translation.includes.every(([title, description]) => title.trim() && description.trim())
      ? translation.includes
      : (idea.copy.includes ?? []);
  return {
    title: entry?.title
      ? t(entry.title)
      : interpolateAgent(translation?.title?.trim() || idea.copy.title, agentName),
    description: entry?.description
      ? t(entry.description)
      : interpolateAgent(translation?.description?.trim() || idea.copy.description, agentName),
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
  const inGallery = placement === 'ideas';
  const copy = localizedIdea(idea, agentName, inGallery);
  const starter = placement === 'starters';
  const inspiration = placement === 'inspiration';

  const topic = idea.pluginId === 'hh-ideas' && isTopicIconKind(idea.id) ? idea.id : undefined;
  return (
    <button
      type="button"
      className={starter ? 'idea-row tab-card' : 'idea-row'}
      data-idea={inGallery ? idea.id : undefined}
      aria-haspopup={!inspiration || ideaOpensDialog(idea) ? 'dialog' : undefined}
      aria-busy={busy || undefined}
      data-busy={busy ? 'true' : undefined}
      disabled={busy}
      onClick={onChoose}
    >
      {inGallery &&
      (topic === 'projects' || topic === 'daily-plan' || topic === 'weekly-report') ? (
        <IdeaDrawing id={topic} />
      ) : topic ? (
        <TopicIcon kind={topic} size={inspiration ? 'menu' : 'card'} />
      ) : (
        <span className="idea-icon" aria-hidden="true">
          <span className="topic-icon-visual">
            <Icon name={ideaIcons[`${idea.id}:${idea.icon}`] ?? idea.icon} />
          </span>
        </span>
      )}
      <span className={inGallery ? 'idea-caption' : 'idea-copy'}>
        <strong>{starter ? (copy.starterTitle ?? copy.title) : copy.title}</strong>
        <span>{copy.description}</span>
      </span>
      {inGallery && galleryEntry(idea)?.group !== 'featured' && <Icon name="chevron" />}
    </button>
  );
}

export function IdeaDialog({
  idea,
  agentName,
  onClose,
  onCompose,
  direct,
}: {
  direct?: IdeaActions | undefined;
  idea: IdeaView;
  agentName?: string;
  onClose(): void;
  onCompose(text: string): void;
}) {
  const [preparing, setPreparing] = useState(false);
  const [failed, setFailed] = useState(false);
  const [repository, setRepository] = useState('https://github.com/hi-harness/hi-harness');
  const [repositoryTouched, setRepositoryTouched] = useState(false);
  const [schedule, setSchedule] = useState(() => t('desktop.ideas.reviewScheduleDefault'));
  const [reviewLanguage, setReviewLanguage] = useState('en');
  const [notificationLanguage, setNotificationLanguage] = useState('zh-CN');
  const [fields, setFields] = useState<JsonValue>();
  const [uncertain, setUncertain] = useState(false);
  const creating = useRef(false);
  const error = uncertain
    ? t('desktop.ideas.checkCreated')
    : failed
      ? t('desktop.ideas.draftUnavailable')
      : '';
  const preparation = useRef(0);
  useEffect(
    () => () => {
      preparation.current++;
    },
    [],
  );
  const requestId = useRef(crypto.randomUUID());
  async function create(title: string, description: string, rules: string[]) {
    if (!direct || creating.current) return;
    creating.current = true;
    const request = ++preparation.current;
    setPreparing(true);
    try {
      const created = await client.followGoal({ title, description, rules });
      if (request === preparation.current) direct.onCreated(created);
    } catch {
      if (request === preparation.current) {
        setUncertain(true);
        setPreparing(false);
      }
    }
  }
  async function start(selection: JsonValue = {}) {
    if (direct) {
      setFields(selection);
      return;
    }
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
  const { title, description, includes, how } = localizedIdea(idea, agentName, !!direct);
  if (idea.form === 'goal')
    return (
      <CreateGoalDialog
        onClose={() => {
          if (!preparing) onClose();
        }}
        preparing={preparing || uncertain}
        error={error}
        direct={!!direct}
        agentName={agentName}
        onCompose={(goalTitle, goalDescription, rules) => {
          if (direct) void create(goalTitle, goalDescription, rules);
          else void start({ title: goalTitle, description: goalDescription });
        }}
      />
    );
  if (direct && (!idea.form || fields)) {
    return (
      <IdeaPreview
        idea={idea}
        title={title}
        description={description}
        selection={fields}
        actions={direct}
        onClose={onClose}
        onBack={fields ? () => setFields(undefined) : undefined}
      />
    );
  }
  if (idea.form === 'github-pr-review') {
    const repositoryValid = githubRepositorySchema.safeParse(repository).success;
    const valid = repositoryValid && ideaScheduleSchema.safeParse(schedule).success;
    const languages = [
      { value: 'en', label: t('desktop.ideas.languageEnglish') },
      { value: 'zh-CN', label: t('desktop.ideas.languageChinese') },
      { value: 'preference', label: t('desktop.ideas.languagePreference') },
    ];
    return (
      <Drawer
        title={title}
        className="prd-dialog goal-form-dialog"
        onClose={onClose}
        focusTitleOnOpen
      >
        <form
          className="goal-create-form"
          onSubmit={(event) => {
            event.preventDefault();
            setRepositoryTouched(true);
            if (valid) {
              let timezone: string | undefined;
              try {
                timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || undefined;
              } catch {
                /* Ask when local time zone is unavailable. */
              }
              void start({
                repository: repository.trim(),
                schedule: schedule.trim(),
                reviewLanguage,
                notificationLanguage,
                ...(timezone ? { timezone } : {}),
              });
            }
          }}
        >
          <p>{description}</p>
          <label>
            {t('desktop.ideas.repository')}
            <Input
              variant="secondary"
              fullWidth
              value={repository}
              onChange={(event) => setRepository(event.target.value)}
              onBlur={() => setRepositoryTouched(true)}
              maxLength={256}
              required
              aria-invalid={repositoryTouched && !repositoryValid}
              aria-describedby={
                repositoryTouched && !repositoryValid ? 'idea-repository-error' : undefined
              }
            />
          </label>
          {repositoryTouched && !repositoryValid && (
            <p id="idea-repository-error" role="alert">
              {t('desktop.ideas.repositoryInvalid')}
            </p>
          )}
          <label>
            {t('desktop.ideas.reviewSchedule')}
            <Input
              variant="secondary"
              fullWidth
              value={schedule}
              onChange={(event) => setSchedule(event.target.value)}
              maxLength={100}
              required
            />
          </label>
          <UiSelect
            label={t('desktop.ideas.reviewLanguage')}
            value={reviewLanguage}
            options={languages}
            onChange={setReviewLanguage}
          />
          <UiSelect
            label={t('desktop.ideas.notificationLanguage')}
            value={notificationLanguage}
            options={languages}
            onChange={setNotificationLanguage}
          />
          {error && <FeedbackToast tone="danger">{error}</FeedbackToast>}
          <footer>
            <button type="submit" className="pill primary" disabled={preparing || !valid}>
              {preparing ? (
                <LoadingLabel>{t('desktop.ideas.preparingDraft')}</LoadingLabel>
              ) : direct ? (
                t('desktop.ideas.previewMessage')
              ) : (
                t('desktop.goal.reviewInMainChat')
              )}
            </button>
          </footer>
        </form>
      </Drawer>
    );
  }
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
  groups,
  extra,
  error,
}: {
  groups: readonly IdeaGroupSectionView[];
  extra?: ReactNode;
  error?: string;
}) {
  const visibleGroups = groups.filter((group) => group.count > 0);

  return (
    <section className="page card-tab ideas-page">
      <div className="card-tab-surface idea-library">
        <header className="card-tab-header">
          <h1>{t('desktop.ideas.title')}</h1>
        </header>
        {error && (
          <div className="ideas-feedback">
            <FeedbackToast tone="danger">{error}</FeedbackToast>
          </div>
        )}
        <div className="idea-groups">
          {extra && <div className="card-tab-grid idea-card-grid ideas-extra-grid">{extra}</div>}
          {visibleGroups.map((group) => (
            <section
              key={group.id}
              className={group.id === 'featured' ? 'idea-favorites' : 'idea-collection'}
              aria-label={ideaGroupTitle(group.id)}
            >
              {group.id !== 'featured' && <h2>{ideaGroupTitle(group.id)}</h2>}
              <div className="idea-set idea-card-grid">{group.content}</div>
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
