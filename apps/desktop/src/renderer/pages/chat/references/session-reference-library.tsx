import { FeedbackToast } from '../../../ui/result-toast.js';
import { referenceDisplayTitle } from '../messages/message-references.js';
import { desktopLanguage, t } from '../../../i18n/locale.js';
import { Fragment, useEffect, useRef, useState } from 'react';
import { Checkbox } from '@heroui/react/checkbox';
import type { SessionReferenceSource } from '@hi-harness/contracts';
import { Drawer, Icon } from '../../../ui/components.js';
import { UiSearchField } from '../../../ui/ui-search-field.js';
import {
  expandReferenceProject,
  isSearchableReferenceSource,
  libraryProjectGroups,
  loadReferenceLibrary,
  loadReferencePages,
  referenceGroups,
  type LibrarySection,
  type ReadProjects,
  type ReadSessions,
} from './session-reference-pages.js';

type Selection = { sourceId: string; id: string };

export function SessionReferenceLibrary({
  sources,
  initialLabel,
  initialQuery,
  readSessions,
  readProjects,
  limit,
  busy,
  error,
  onClose,
  onInsert,
}: {
  sources: readonly SessionReferenceSource[];
  initialLabel: string;
  initialQuery: string;
  readSessions: ReadSessions;
  readProjects: ReadProjects;
  limit: number;
  busy: boolean;
  error: string;
  onClose: () => void;
  onInsert: (values: Selection[]) => void;
}) {
  const [label, setLabel] = useState(initialLabel);
  const [query, setQuery] = useState(initialQuery);
  const [sections, setSections] = useState<LibrarySection[]>([]);
  const [loadFailed, setLoadFailed] = useState(false);
  const [sectionRequests, setSectionRequests] = useState<Record<string, 'loading' | 'failed'>>({});
  const loadingSections = useRef(new Set<string>());
  const [selected, setSelected] = useState<Selection[]>([]);
  const [loading, setLoading] = useState(true);
  const generation = useRef(0);
  const list = useRef<HTMLDivElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const available = sources.filter(isSearchableReferenceSource);
  const tabs = available.filter(
    (source, index) => available.findIndex((entry) => entry.label === source.label) === index,
  );
  const searchQuery = query.trim();
  useEffect(() => {
    const frame = requestAnimationFrame(() => search.current?.focus());
    return () => cancelAnimationFrame(frame);
  }, []);
  useEffect(() => {
    const version = ++generation.current;
    const matching = sources.filter(
      (source) => source.label === label && isSearchableReferenceSource(source),
    );
    setSections([]);
    setLoadFailed(false);
    setLoading(true);
    setSectionRequests({});
    loadingSections.current.clear();
    list.current?.scrollTo(0, 0);
    const timer = setTimeout(
      () => {
        void loadReferenceLibrary(matching, searchQuery, readSessions, readProjects).then(
          (result) => {
            if (version !== generation.current) return;
            setSections(result.sections);
            setLoadFailed(result.failed);
            setLoading(false);
          },
        );
      },
      searchQuery ? 120 : 0,
    );
    return () => {
      clearTimeout(timer);
      generation.current++;
    };
  }, [sources, label, searchQuery, readSessions, readProjects]);

  async function loadMore(section: LibrarySection) {
    if (busy || loadingSections.current.has(section.key)) return;
    const version = generation.current;
    loadingSections.current.add(section.key);
    setSectionRequests((previous) => ({ ...previous, [section.key]: 'loading' }));
    try {
      let next: LibrarySection;
      let failed = false;
      if ('project' in section) {
        next = await expandReferenceProject(section, searchQuery, readProjects);
      } else {
        const pages = await loadReferencePages(
          section.pages.map((page) => page.source),
          searchQuery,
          readSessions,
          section.pages,
        );
        failed = pages.some((page) => page.failed);
        next = { ...section, pages, items: referenceGroups(pages)[0]?.items ?? [] };
      }
      if (version !== generation.current) return;
      setSections((previous) => previous.map((item) => (item.key === section.key ? next : item)));
      setSectionRequests(({ [section.key]: _handled, ...previous }) =>
        failed ? { ...previous, [section.key]: 'failed' } : previous,
      );
    } catch {
      if (version === generation.current)
        setSectionRequests((previous) => ({ ...previous, [section.key]: 'failed' }));
    } finally {
      if (version === generation.current) loadingSections.current.delete(section.key);
    }
  }

  function toggle(sourceId: string, id: string) {
    const matches = (value: Selection) => value.sourceId === sourceId && value.id === id;
    setSelected((previous) => {
      if (previous.some(matches)) return previous.filter((value) => !matches(value));
      if (previous.length >= limit) return previous;
      return [...previous, { sourceId, id }];
    });
  }

  return (
    <Drawer
      title={t('desktop.referenceLibrary.title')}
      className="reference-library"
      onClose={onClose}
    >
      <div
        className="reference-library-tabs"
        role="group"
        aria-label={t('desktop.referenceLibrary.sources')}
      >
        {tabs.map((source) => (
          <button
            key={source.label}
            type="button"
            aria-pressed={label === source.label}
            disabled={busy}
            onClick={() => setLabel(source.label)}
          >
            {source.iconUrl && <img className="chat-reference-icon" src={source.iconUrl} alt="" />}
            {source.label}
          </button>
        ))}
      </div>
      <UiSearchField
        className="reference-library-search"
        ref={search}
        ariaLabel={t('desktop.referenceLibrary.searchHistory')}
        placeholder={t('desktop.referenceLibrary.search')}
        maxLength={200}
        value={query}
        isDisabled={busy}
        onChange={setQuery}
        onKeyDown={(event) => {
          if (event.key !== 'Escape' || event.nativeEvent.isComposing) return;
          event.preventDefault();
          event.stopPropagation();
          onClose();
        }}
      />
      <div
        className="reference-library-list"
        ref={list}
        role="group"
        aria-label={t('desktop.referenceLibrary.history')}
        aria-busy={loading}
      >
        {sections.map((section) => {
          const project =
            'project' in section
              ? (section.project?.name ?? t('desktop.referenceLibrary.ungrouped'))
              : undefined;
          const hasMore =
            'project' in section
              ? Boolean(section.nextCursor)
              : section.pages.some((page) => page.nextCursor);
          const request = sectionRequests[section.key];
          return (
            <section key={section.key} aria-label={project} aria-busy={request === 'loading'}>
              {libraryProjectGroups(section).map((group) => (
                <Fragment key={group.key}>
                  {group.project !== undefined && (
                    <h3 className="reference-library-project">
                      <Icon name="folder" />
                      {group.project?.name ?? t('desktop.referenceLibrary.ungrouped')}
                    </h3>
                  )}
                  {group.items.map((item) => {
                    const title = referenceDisplayTitle(item.title);
                    const checked = selected.some(
                      (value) => value.sourceId === item.source.id && value.id === item.id,
                    );
                    return (
                      <Checkbox
                        key={JSON.stringify([item.source.id, item.id])}
                        aria-label={t('desktop.referenceLibrary.quoteTitle', {
                          title,
                        })}
                        isSelected={checked}
                        isDisabled={busy || (!checked && selected.length >= limit)}
                        onChange={() => toggle(item.source.id, item.id)}
                      >
                        <Checkbox.Content className="reference-library-row">
                          <Checkbox.Control>
                            <Checkbox.Indicator />
                          </Checkbox.Control>
                          {item.source.iconUrl && (
                            <img className="chat-reference-icon" src={item.source.iconUrl} alt="" />
                          )}
                          <span className="reference-library-row-title" data-ui-tooltip={title}>
                            {title}
                          </span>
                          {item.updatedAt && (
                            <time dateTime={item.updatedAt}>
                              {new Date(item.updatedAt).toLocaleDateString(desktopLanguage(), {
                                month: 'numeric',
                                day: 'numeric',
                              })}
                            </time>
                          )}
                        </Checkbox.Content>
                      </Checkbox>
                    );
                  })}
                </Fragment>
              ))}
              {request === 'failed' && (
                <FeedbackToast tone="danger">
                  {t('desktop.referenceLibrary.moreUnavailable')}
                </FeedbackToast>
              )}
              {hasMore && (
                <button
                  className="reference-library-more"
                  type="button"
                  aria-label={
                    project
                      ? t('desktop.referenceLibrary.expandTitle', { title: String(project) })
                      : undefined
                  }
                  disabled={busy || request === 'loading'}
                  onClick={() => void loadMore(section)}
                >
                  {request === 'loading'
                    ? t('desktop.referenceLibrary.loading')
                    : t('desktop.referenceLibrary.expand')}
                </button>
              )}
            </section>
          );
        })}
        {sections.every((section) => !section.items.length) && !loading && !loadFailed && (
          <p>{t('desktop.referenceLibrary.noChats')}</p>
        )}
        {loadFailed && (
          <FeedbackToast tone="danger">
            {t('desktop.referenceLibrary.partialFailure')}
          </FeedbackToast>
        )}
        {loading && <p role="status">{t('desktop.referenceLibrary.loading')}</p>}
      </div>
      {error && <FeedbackToast tone="danger">{error}</FeedbackToast>}
      <footer className="reference-library-footer">
        <span aria-live="polite">
          {selected.length
            ? t('desktop.referenceLibrary.selectedCount', { count: String(selected.length) })
            : limit
              ? t('desktop.referenceLibrary.selectChats')
              : t('desktop.referenceLibrary.limitReached')}
        </span>
        <button
          className="pill"
          type="button"
          disabled={busy || !selected.length || selected.length > limit}
          onClick={() => onInsert(selected)}
        >
          {busy
            ? t('desktop.referenceLibrary.loading')
            : t('desktop.referenceLibrary.addToMessage')}
        </button>
      </footer>
    </Drawer>
  );
}
