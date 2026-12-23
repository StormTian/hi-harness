import { useBackdropDismiss } from '../../ui/use-backdrop-dismiss.js';
import { FeedbackToast } from '../../ui/result-toast.js';
import { OverlayPresence } from '../../ui/overlay-presence.js';
import { desktopLanguage, t } from '../../i18n/locale.js';
import { LoadingLabel } from '../../ui/loading.js';
import { useEffect, useRef, useState, type FormEvent, type Key, type ReactNode } from 'react';
import { Button } from '@heroui/react/button';
import { Input } from '@heroui/react/input';
import { ListBox } from '@heroui/react/list-box';
import { Select } from '@heroui/react/select';
import { Tabs } from '@heroui/react/tabs';
import { TextArea } from '@heroui/react/textarea';
import { ToggleButton } from '@heroui/react/toggle-button';
import { ToggleButtonGroup } from '@heroui/react/toggle-button-group';
import type { MemoryEntry, MemoryEntryCard, MemoryEntryInput } from '@hi-harness/client-sdk';
import { client } from '../../host/chat-client.js';
import { HeroUIControlIcon, Icon, IconButton } from '../../ui/components.js';
import { MemoryPanel } from './memory-panel.js';
import { UiEmptyState } from '../../ui/ui-empty-state.js';
import {
  memoryTypeFilterOptions,
  memoryTypeLabel,
  memoryTypeOptions,
  type MemoryTypeFilter,
} from './memory-type-options.js';
import { UiSelect } from '../../ui/ui-select.js';
import { UiSearchField } from '../../ui/ui-search-field.js';

const certaintyLabels = {
  get reported() {
    return t('desktop.memory.reported');
  },
  get confirmed() {
    return t('desktop.memory.confirmation');
  },
  get inferred() {
    return t('desktop.memory.inference');
  },
} as const;
const scopeLabels = {
  get user() {
    return t('desktop.memory.personal');
  },
  get workspace() {
    return t('desktop.memory.workspace');
  },
  get session() {
    return t('desktop.memory.conversation');
  },
} as const;
const pageLimit = 20;

const searchModes = [
  {
    value: 'text',
    get label() {
      return t('desktop.memory.keyword');
    },
  },
  {
    value: 'similar',
    get label() {
      return t('desktop.memory.similar');
    },
  },
] as const;
type SearchMode = (typeof searchModes)[number]['value'];
type MemoryFields = Pick<MemoryEntryInput, 'type' | 'title' | 'content'>;

/** showModal 弹窗外壳：打开时聚焦、Esc 关闭、关闭后还原焦点。 */
export function MemoryDialog({
  className,
  label,
  trigger,
  onClose,
  children,
}: {
  className: string;
  label: string;
  trigger: HTMLButtonElement | null;
  onClose(): void;
  children: ReactNode;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const backdrop = useBackdropDismiss(onClose);
  useEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => {
      element?.close();
      if (trigger?.isConnected) trigger.focus({ preventScroll: true });
    };
  }, [trigger]);
  useEffect(() => {
    dialog.current?.querySelector('h2')?.focus({ preventScroll: true });
  }, [label]);
  useEffect(() => {
    const element = dialog.current!;
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.isComposing || event.defaultPrevented) return;
      // 优先让 HeroUI 关闭下拉或清除搜索，再处理弹窗的 Escape。
      const target = event.target;
      if (
        target instanceof Element &&
        target.closest('.memory-search-mode-popover, .memory-search-mode [aria-expanded="true"]')
      ) {
        return;
      }
      if (
        target instanceof HTMLInputElement &&
        target.value &&
        target.matches('.search-field__input')
      ) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      if (!event.repeat) onClose();
    };
    element.addEventListener('keydown', closeOnEscape);
    return () => element.removeEventListener('keydown', closeOnEscape);
  }, [onClose]);
  return (
    <dialog
      ref={dialog}
      className={className}
      aria-label={label}
      {...backdrop}
      onCancel={(event) => {
        event.preventDefault();
        event.stopPropagation();
        onClose();
      }}
    >
      {children}
    </dialog>
  );
}

export function MemoryLibraryDialog({
  agentName,
  trigger,
  onClose,
}: {
  agentName: string;
  trigger: HTMLButtonElement | null;
  onClose(): void;
}) {
  const title = t('desktop.memory.title');
  const [view, setView] = useState<'list' | 'graph'>('list');
  const libraryTab = useRef<HTMLDivElement>(null);

  return (
    <MemoryDialog
      className="memory-dialog memory-library-dialog"
      label={title}
      trigger={trigger}
      onClose={onClose}
    >
      <Tabs
        className="memory-page"
        selectedKey={view}
        onSelectionChange={(key) => {
          if (key === 'list' || key === 'graph') setView(key);
        }}
      >
        <header className="memory-page-head">
          <h2 tabIndex={-1}>{title}</h2>
          <Tabs.ListContainer className="memory-view-tabs">
            <Tabs.List aria-label={t('desktop.memory.view')}>
              <Tabs.Tab id="list" ref={libraryTab}>
                {t('desktop.memory.library')}
                <Tabs.Indicator />
              </Tabs.Tab>
              <Tabs.Tab id="graph">
                {t('desktop.memory.graph')}
                <Tabs.Indicator />
              </Tabs.Tab>
            </Tabs.List>
          </Tabs.ListContainer>
          <IconButton icon="close" label={t('desktop.memory.close')} onClick={onClose} />
        </header>
        <Tabs.Panel id="list" className="memory-view-panel" shouldForceMount>
          <MemoryEntries />
        </Tabs.Panel>
        <Tabs.Panel id="graph" className="memory-graph-scroll">
          <MemoryPanel
            agentName={agentName}
            graphOnly
            onBackToLibrary={() => {
              setView('list');
              libraryTab.current?.focus();
            }}
          />
        </Tabs.Panel>
      </Tabs>
    </MemoryDialog>
  );
}

function MemoryEntries() {
  const [entries, setEntries] = useState<MemoryEntryCard[]>([]);
  const [page, setPage] = useState(0);
  const [typeCounts, setTypeCounts] = useState<Record<MemoryEntry['type'], number>>();
  const [total, setTotal] = useState(0);
  const [typeFilter, setTypeFilter] = useState<MemoryTypeFilter>('all');
  const [mode, setMode] = useState<SearchMode>('text');
  const [query, setQuery] = useState('');
  const [listedSearch, setListedSearch] = useState<{ text: string; mode: SearchMode }>({
    text: '',
    mode: 'text',
  });
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const latestRequest = useRef(0);
  const openingDetail = useRef(0);
  const list = useRef<HTMLDivElement>(null);
  const searchInput = useRef<HTMLInputElement>(null);
  const searchModeTrigger = useRef<HTMLButtonElement>(null);
  const [searchModePortal, setSearchModePortal] = useState<HTMLDialogElement>();
  const [selection, setSelection] = useState<{
    entry: MemoryEntryCard;
    trigger: HTMLButtonElement;
  }>();
  const [detailError, setDetailError] = useState('');
  const [detail, setDetail] = useState<MemoryEntry>();
  const [createTrigger, setCreateTrigger] = useState<HTMLButtonElement | null>(null);

  function closeDetail() {
    ++openingDetail.current;
    setSelection(undefined);
    setDetail(undefined);
    setDetailError('');
  }
  async function openDetail(entry: MemoryEntryCard, trigger: HTMLButtonElement) {
    const request = ++openingDetail.current;
    setSelection({ entry, trigger });
    setDetail(undefined);
    setDetailError('');
    try {
      const full = await client.memoryEntry(entry.memoryId);
      if (request === openingDetail.current) setDetail(full);
    } catch (reason) {
      if (request === openingDetail.current)
        setDetailError(reason instanceof Error ? reason.message : t('desktop.memory.readFailed'));
    }
  }

  const load = (
    nextPage: number,
    nextType: MemoryTypeFilter = typeFilter,
    text: string = query,
    searchMode: SearchMode = mode,
  ) => {
    closeDetail();
    const request = ++latestRequest.current;
    setBusy(true);
    setError('');
    const needle = text.trim();
    const done = (fresh: MemoryEntryCard[], totalCount: number, counts?: typeof typeCounts) => {
      if (request !== latestRequest.current) return;
      setEntries(fresh);
      setPage(nextPage);
      setTotal(totalCount);
      if (counts) setTypeCounts(counts);
      setListedSearch({ text: needle, mode: searchMode });
      setBusy(false);
      setLoaded(true);
      list.current?.scrollTo({ top: 0 });
    };
    const fail = (failure: unknown, message: string) => {
      if (request !== latestRequest.current) return;
      setError(failure instanceof Error ? failure.message : message);
      setBusy(false);
    };
    if (searchMode === 'similar' && needle) {
      void client
        .similarMemories(needle, undefined, nextType === 'all' ? undefined : nextType)
        .then((result) => done([...result.items], result.items.length))
        .catch((failure: unknown) => fail(failure, t('desktop.memory.searchFailed')));
      return;
    }
    void client
      .memoryEntryCards({
        ...(nextPage > 0 ? { cursor: String(nextPage * pageLimit) } : {}),
        ...(nextType !== 'all' ? { type: nextType } : {}),
        ...(searchMode === 'text' && needle ? { text: needle } : {}),
        limit: pageLimit,
      })
      .then((result) => done([...result.items], result.total ?? 0, result.typeCounts))
      .catch((failure: unknown) => fail(failure, t('desktop.memory.readFailed')));
  };

  useEffect(() => {
    load(0);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const search = (event: FormEvent) => {
    event.preventDefault();
    if (!busy) load(0);
  };

  const switchType = (next: MemoryTypeFilter) => {
    setTypeFilter(next);
    load(0, next);
  };

  const switchMode = (next: SearchMode) => {
    setMode(next);
    if (query.trim() || listedSearch.text) load(0, typeFilter, query, next);
  };

  const totalPages = Math.max(1, Math.ceil(total / pageLimit));
  const showingSimilar = listedSearch.mode === 'similar' && Boolean(listedSearch.text);
  const allTypeCount =
    typeCounts && Object.values(typeCounts).reduce((sum, count) => sum + count, 0);
  const showTypeCounts = !showingSimilar && !!allTypeCount;
  const emptyReason = listedSearch.text ? 'search' : typeFilter !== 'all' ? 'filter' : 'library';
  const navigate = (nextPage: number) =>
    load(nextPage, typeFilter, listedSearch.text, listedSearch.mode);

  return (
    <div className="memory-library">
      <div className="memory-toolbar">
        <form className="memory-entry-search" role="search" onSubmit={search}>
          <UiSearchField
            ariaLabel={t('desktop.memory.search')}
            placeholder={t('desktop.memory.searchPlaceholder')}
            ref={searchInput}
            value={query}
            onChange={setQuery}
            onClear={() => load(0, typeFilter, '')}
          />
          <Button
            type="submit"
            variant="secondary"
            className="memory-search-submit"
            isDisabled={busy}
          >
            {t('desktop.memory.submitSearch')}
          </Button>
        </form>
        <Select
          aria-label={t('desktop.memory.searchMethod')}
          className="memory-search-mode"
          variant="secondary"
          value={mode}
          isDisabled={busy}
          onOpenChange={(open: boolean) => {
            if (open)
              setSearchModePortal(searchModeTrigger.current?.closest('dialog') ?? undefined);
          }}
          onChange={(value: Key | null) => {
            if (value === 'text' || value === 'similar') switchMode(value);
          }}
        >
          <Select.Trigger ref={searchModeTrigger}>
            <Select.Value />
            <Select.Indicator>
              <span aria-hidden="true">
                <HeroUIControlIcon name="chevron-down" />
              </span>
            </Select.Indicator>
          </Select.Trigger>
          <Select.Popover
            className="memory-search-mode-popover"
            placement="bottom start"
            isNonModal
            {...(searchModePortal && {
              boundaryElement: searchModePortal,
              UNSTABLE_portalContainer: searchModePortal,
            })}
          >
            <ListBox>
              {searchModes.map(({ value, label }) => (
                <ListBox.Item key={value} id={value}>
                  {label}
                  <ListBox.ItemIndicator />
                </ListBox.Item>
              ))}
            </ListBox>
          </Select.Popover>
        </Select>
        <button
          type="button"
          className="pill primary memory-create-action"
          aria-haspopup="dialog"
          onClick={(event) => setCreateTrigger(event.currentTarget)}
        >
          {t('desktop.memory.new')}
        </button>
      </div>
      <ToggleButtonGroup
        className="memory-category-filter"
        aria-label={t('desktop.memory.filter')}
        size="sm"
        isDetached
        isDisabled={busy}
        selectionMode="single"
        disallowEmptySelection
        selectedKeys={[typeFilter]}
        onSelectionChange={(keys) => {
          const next = memoryTypeFilterOptions().find(({ value }) => keys.has(value));
          if (next && next.value !== typeFilter) switchType(next.value as MemoryTypeFilter);
        }}
      >
        {memoryTypeFilterOptions().map(({ value, label }) => (
          <ToggleButton
            id={value}
            key={value}
            onPress={() => {
              if (value === typeFilter) switchType(typeFilter);
            }}
          >
            {label}
            {showTypeCounts && typeCounts && (
              <span className="memory-category-count">
                {' '}
                {value === 'all' ? allTypeCount : typeCounts[value as MemoryEntry['type']]}
              </span>
            )}
          </ToggleButton>
        ))}
      </ToggleButtonGroup>
      <div
        className="memory-entries"
        ref={list}
        role="region"
        aria-label={t('desktop.memory.entries')}
        aria-busy={busy}
        tabIndex={0}
      >
        {error && <FeedbackToast tone="danger">{error}</FeedbackToast>}
        {(!loaded || (busy && !entries.length)) && !error && (
          <p role="status">
            <LoadingLabel>{t('desktop.memory.loading')}</LoadingLabel>
          </p>
        )}
        {loaded && !busy && !entries.length && !error && (
          <UiEmptyState
            className="memory-result-empty"
            media={<Icon name={emptyReason === 'search' ? 'search' : 'file'} />}
            title={t(
              emptyReason === 'search'
                ? 'desktop.memory.noSearchResults'
                : emptyReason === 'filter'
                  ? 'desktop.memory.noTypeResults'
                  : 'desktop.memory.empty',
            )}
            description={emptyReason === 'library' ? t('desktop.memory.emptyHint') : undefined}
          >
            {emptyReason !== 'library' && (
              <button
                type="button"
                className="button button--sm button--secondary ui-empty-action"
                onClick={() => {
                  if (emptyReason === 'search') {
                    setQuery('');
                    load(0, typeFilter, '');
                    searchInput.current?.focus();
                  } else {
                    setTypeFilter('all');
                    load(0, 'all', '');
                    list.current?.focus();
                  }
                }}
              >
                {t(
                  emptyReason === 'search'
                    ? 'desktop.memory.clearSearch'
                    : 'desktop.memory.showAllTypes',
                )}
              </button>
            )}
          </UiEmptyState>
        )}
        {entries.map((entry) => (
          <article key={entry.memoryId} className="memory-entry-card">
            <button
              type="button"
              className="memory-entry"
              aria-label={t('desktop.memory.open', {
                title: String(entry.title),
                type: String(memoryTypeLabel(entry.type)),
              })}
              aria-haspopup="dialog"
              onClick={(event) => void openDetail(entry, event.currentTarget)}
            >
              <strong>{entry.title}</strong>
              <span className="memory-entry-meta">
                {memoryTypeLabel(entry.type)}
                {entry.type === 'user' &&
                  entry.certainty === 'inferred' &&
                  ' · ' + t('desktop.memory.inferredPreference')}{' '}
                · {scopeLabels[entry.applicability]} ·{' '}
                {t(
                  entry.review?.promoted
                    ? 'desktop.memory.activeProfile'
                    : entry.certainty === 'inferred'
                      ? 'desktop.memory.pendingConfirmation'
                      : 'desktop.memory.onDemand',
                )}
                {entry.importance && ` · ${entry.importance.value}/100`}
              </span>
              <span className="memory-entry-preview">{entry.content}</span>
            </button>
          </article>
        ))}
      </div>
      {loaded && total > 0 && (
        <footer className="memory-library-footer">
          <span>{t('desktop.memory.count', { count: total })}</span>
          {!showingSimilar && totalPages > 1 && (
            <nav className="memory-pager" aria-label={t('desktop.memory.pagination')}>
              <button
                type="button"
                disabled={busy || page === 0}
                onClick={() => navigate(page - 1)}
              >
                {t('desktop.memory.previous')}
              </button>
              <span>{t('desktop.memory.currentPage', { page: page + 1, total: totalPages })}</span>
              <button
                type="button"
                disabled={busy || page + 1 >= totalPages}
                onClick={() => navigate(page + 1)}
              >
                {t('desktop.memory.next')}
              </button>
            </nav>
          )}
        </footer>
      )}
      {selection && (
        <MemoryDialog
          className="memory-dialog memory-entry-dialog"
          label={detail?.title ?? selection.entry.title}
          trigger={selection.trigger}
          onClose={closeDetail}
        >
          {detail ? (
            <MemoryDetail
              entry={detail}
              onClose={closeDetail}
              onChanged={(updated, action) => {
                if (
                  action === 'deleted' ||
                  (updated.type === 'observation' && !updated.importance)
                ) {
                  closeDetail();
                  setEntries((current) =>
                    current.filter((item) => item.memoryId !== updated.memoryId),
                  );
                  setTypeCounts(
                    (counts) => counts && { ...counts, [updated.type]: counts[updated.type] - 1 },
                  );
                  setTotal((current) => Math.max(0, current - 1));
                  const lastPage = Math.max(0, Math.ceil((total - 1) / pageLimit) - 1);
                  navigate(Math.min(page, lastPage));
                  list.current?.focus();
                } else {
                  setEntries((current) =>
                    current.map((item) => (item.memoryId === updated.memoryId ? updated : item)),
                  );
                  setDetail((current) =>
                    current?.memoryId === updated.memoryId ? updated : current,
                  );
                }
              }}
            />
          ) : (
            <section>
              <header className="memory-detail-head">
                <h2 tabIndex={-1}>{selection.entry.title}</h2>
                <IconButton icon="close" label={t('desktop.memory.close')} onClick={closeDetail} />
              </header>
              <div className="memory-dialog-body">
                {detailError ? (
                  <FeedbackToast tone="danger">{detailError}</FeedbackToast>
                ) : (
                  <LoadingLabel>{t('desktop.memory.loading')}</LoadingLabel>
                )}
              </div>
            </section>
          )}
        </MemoryDialog>
      )}
      <OverlayPresence>
        {createTrigger && (
          <MemoryDialog
            className="memory-dialog memory-create-dialog"
            label={t('desktop.memory.new')}
            trigger={createTrigger}
            onClose={() => setCreateTrigger(null)}
          >
            <MemoryEdit
              title={t('desktop.memory.new')}
              initial={{ type: 'experience', title: '', content: '' }}
              onClose={() => setCreateTrigger(null)}
              onSave={async (input) => {
                const created = await client.createMemoryEntry(input);
                if (created.type !== 'observation' || created.importance) {
                  setTypeCounts(
                    (counts) => counts && { ...counts, [created.type]: counts[created.type] + 1 },
                  );
                }
                setCreateTrigger(null);
                load(0);
              }}
            />
          </MemoryDialog>
        )}
      </OverlayPresence>
    </div>
  );
}

export function MemoryDetail({
  initiallyEditing = false,
  onBusyChange,
  entry,
  onClose,
  onChanged,
}: {
  initiallyEditing?: boolean;
  onBusyChange?(busy: boolean): void;
  entry: MemoryEntry;
  onClose(): void;
  onChanged(entry: MemoryEntry, action: 'updated' | 'deleted'): void;
}) {
  const [editing, setEditing] = useState(initiallyEditing);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState('');
  const cancelDelete = () => {
    if (deleting) return;
    setConfirmDelete(false);
    setError('');
  };
  const remove = async () => {
    setDeleting(true);
    onBusyChange?.(true);
    setError('');
    try {
      await client.deleteMemoryEntry(entry.memoryId, entry.revision);
      onChanged(entry, 'deleted');
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : t('desktop.memory.deleteFailed'));
      setDeleting(false);
      onBusyChange?.(false);
    }
  };
  const editButton = useRef<HTMLButtonElement>(null);
  function finishEdit() {
    if (initiallyEditing) return onClose();
    setEditing(false);
    requestAnimationFrame(() => editButton.current?.focus({ preventScroll: true }));
  }
  return (
    <>
      {editing ? (
        <MemoryEdit
          title={t('desktop.memory.edit')}
          typeEditable={false}
          initial={{
            type: entry.type,
            title: entry.title,
            content: entry.content,
          }}
          onClose={finishEdit}
          onSave={async ({ title, content }) => {
            onBusyChange?.(true);
            try {
              const updated = await client.updateMemoryEntry(entry.memoryId, entry.revision, {
                title,
                content,
              });
              finishEdit();
              onChanged(updated, 'updated');
            } finally {
              onBusyChange?.(false);
            }
          }}
        />
      ) : (
        <>
          <header className="memory-detail-head">
            <div>
              <p className="memory-detail-kicker">
                {memoryTypeLabel(entry.type)} · {scopeLabels[entry.applicability]}
              </p>
              <h2 tabIndex={-1}>{entry.title}</h2>
            </div>
            <IconButton icon="close" label={t('desktop.memory.close')} onClick={onClose} />
          </header>
          <div className="memory-dialog-body">
            <p className="memory-detail-content">{entry.content}</p>
            <div className="memory-detail-context">
              <p className="memory-detail-meta">
                {certaintyLabels[entry.certainty]} · {scopeLabels[entry.applicability]} ·
                {entry.origin === 'user'
                  ? t('desktop.memory.manual')
                  : t('desktop.memory.automatic')}
                {entry.review?.promoted && t('desktop.memory.promoted')}
              </p>
              {entry.importance && (
                <p className="memory-detail-note">
                  {t('desktop.memory.scoreReason')}
                  {entry.importance.reason}
                </p>
              )}
              {entry.uncertainty && (
                <p className="memory-detail-note">
                  {t('desktop.memory.uncertainty')}
                  {entry.uncertainty}
                </p>
              )}
              <p className="memory-detail-meta">
                {t('desktop.memory.created')}
                {entry.createdAt.slice(0, 16).replace('T', ' ')}
                {entry.updatedAt &&
                  t('desktop.memory.updated', {
                    time: String(entry.updatedAt.slice(0, 16).replace('T', ' ')),
                  })}
              </p>
              {entry.wikiPending && <p role="status">{t('desktop.preference.syncing')}</p>}
              {entry.certainty === 'inferred' && entry.profileReason && (
                <p className="memory-detail-note">{entry.profileReason}</p>
              )}
              {!!entry.changes?.length && (
                <details className="memory-sources ui-disclosure">
                  <summary>{t('desktop.memory.editHistory')}</summary>
                  <ul>
                    {entry.changes.map((change) => (
                      <li key={change.at}>
                        <time dateTime={change.at}>
                          {new Date(change.at).toLocaleString(desktopLanguage())}
                        </time>
                        <strong>{change.previousTitle}</strong>
                        <p>{change.previousContent}</p>
                      </li>
                    ))}
                  </ul>
                </details>
              )}
              {entry.sources?.length ? (
                <details className="memory-sources ui-disclosure">
                  <summary>
                    {t('desktop.memory.sourceCount', { count: entry.sources.length })}
                  </summary>
                  <ul>
                    {entry.sources.map((source) => (
                      <li key={source.sourceId}>
                        {source.sourceConversation && (
                          <>
                            <p className="memory-detail-meta">
                              {t('desktop.memory.sourceSession')}
                              {source.sourceConversation.title ?? source.sourceConversation.id}
                              {source.sourceConversation.kind &&
                                t('desktop.memory.sourceKind', {
                                  kind: t(
                                    source.sourceConversation.kind === 'group'
                                      ? 'desktop.memory.group'
                                      : 'desktop.memory.direct',
                                  ),
                                })}
                            </p>
                            <p className="memory-detail-meta">
                              {source.sourceConversation.app}
                              {source.sourceConversation.connectionId &&
                                t('desktop.memory.connection', {
                                  id: String(source.sourceConversation.connectionId),
                                })}
                              {t('desktop.memory.sessionId', {
                                id: String(source.sourceConversation.id),
                              })}
                            </p>
                            {source.sourceConversation.messages?.length ? (
                              <p className="memory-detail-meta">
                                {t('desktop.memory.messages')}
                                {source.sourceConversation.messages
                                  .map(
                                    (message) =>
                                      `${message.id}${message.threadId ? t('desktop.memory.thread', { id: String(message.threadId) }) : ''}${message.rootMessageId ? t('desktop.memory.rootMessage', { id: String(message.rootMessageId) }) : ''}`,
                                  )
                                  .join('；')}
                              </p>
                            ) : null}
                          </>
                        )}
                        <span className="pill">{source.origin ?? source.role}</span>{' '}
                        <span className="memory-source-text">{source.text}</span>
                        {entry.evidence
                          ?.filter((ref) => ref.sourceId === source.sourceId)
                          .map((ref, index) => (
                            <blockquote key={index}>{ref.quote}</blockquote>
                          ))}
                      </li>
                    ))}
                  </ul>
                </details>
              ) : (
                <p className="memory-detail-meta">{t('desktop.memory.manualNoSources')}</p>
              )}
            </div>
          </div>
          <footer className="memory-dialog-footer">
            {error && <FeedbackToast tone="danger">{error}</FeedbackToast>}
            {confirmDelete ? (
              <>
                <span className="memory-detail-score">{t('desktop.memory.deleteQuestion')}</span>
                <div
                  className="memory-detail-actions"
                  role="group"
                  aria-label={t('desktop.memory.confirmDelete')}
                >
                  <button
                    type="button"
                    className="pill"
                    autoFocus
                    disabled={deleting}
                    onClick={cancelDelete}
                  >
                    {t('desktop.memory.cancel')}
                  </button>
                  <button
                    type="button"
                    className="pill memory-dialog-danger"
                    disabled={deleting}
                    onClick={() => void remove()}
                  >
                    {deleting ? (
                      <LoadingLabel>{t('desktop.memory.deleting')}</LoadingLabel>
                    ) : (
                      t('desktop.memory.confirmDelete')
                    )}
                  </button>
                </div>
              </>
            ) : (
              <>
                <button type="button" className="pill" onClick={() => setConfirmDelete(true)}>
                  {t('desktop.memory.delete')}
                </button>
                <button
                  type="button"
                  className="pill primary"
                  ref={editButton}
                  onClick={() => setEditing(true)}
                >
                  {t('desktop.memory.editAction')}
                </button>
              </>
            )}
          </footer>
        </>
      )}
    </>
  );
}

function MemoryEdit({
  title,
  initial,
  typeEditable = true,
  onClose,
  onSave,
}: {
  title: string;
  initial: MemoryFields;
  typeEditable?: boolean;
  onClose(): void;
  onSave(input: MemoryFields): Promise<void>;
}) {
  const [form, setForm] = useState(initial);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const content = useRef<HTMLTextAreaElement>(null);
  const changed =
    form.title !== initial.title || form.content !== initial.content || form.type !== initial.type;
  useEffect(() => {
    if (!typeEditable) content.current?.focus({ preventScroll: true });
  }, [typeEditable]);
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!form.title.trim() || !form.content.trim()) {
      setError(t('desktop.memory.requiredFields'));
      return;
    }
    setBusy(true);
    setError('');
    try {
      await onSave({
        ...form,
        title: form.title.trim(),
      });
    } catch (failure) {
      setError(
        failure instanceof Error && failure.message.includes('conflict')
          ? t('desktop.memory.changed')
          : failure instanceof Error
            ? failure.message
            : t('desktop.memory.saveFailed'),
      );
      setBusy(false);
    }
  };
  return (
    <form className="memory-edit" onSubmit={submit}>
      <header className="memory-detail-head">
        <div>
          <h2 tabIndex={-1}>{title}</h2>
        </div>
        <IconButton
          icon="close"
          label={t('desktop.memory.close')}
          disabled={busy}
          onClick={onClose}
        />
      </header>
      <div className="memory-dialog-body memory-edit-fields" data-type-editable={typeEditable}>
        <label>
          {t('desktop.memory.name')}
          <Input
            variant="secondary"
            fullWidth
            readOnly={busy}
            value={form.title}
            maxLength={300}
            aria-label={t('desktop.memory.titlePlaceholder')}
            onChange={(event) => setForm({ ...form, title: event.target.value })}
          />
        </label>
        {typeEditable && (
          <UiSelect
            label={t('desktop.memory.type')}
            accessibleLabel={t('desktop.memory.typeLabel')}
            value={form.type}
            options={memoryTypeOptions()}
            disabled={busy}
            onChange={(value) => setForm({ ...form, type: value as MemoryFields['type'] })}
          />
        )}
        {form.type === 'observation' && (
          <p className="memory-detail-note">
            {typeEditable ? t('desktop.memory.manualScoring') : t('desktop.memory.editScoring')}
          </p>
        )}
        <label className="memory-edit-content">
          {t('desktop.memory.content')}
          <TextArea
            variant="secondary"
            fullWidth
            ref={content}
            readOnly={busy}
            value={form.content}
            maxLength={12000}
            rows={6}
            aria-label={t('desktop.memory.contentPlaceholder')}
            onChange={(event) => setForm({ ...form, content: event.target.value })}
          />
        </label>
        {error && <FeedbackToast tone="danger">{error}</FeedbackToast>}
      </div>
      <footer className="memory-dialog-footer">
        <button type="button" className="pill" disabled={busy} onClick={onClose}>
          {t('desktop.memory.cancel')}
        </button>
        <button
          type="submit"
          className="pill primary"
          disabled={busy || (!typeEditable && !changed)}
        >
          {busy ? (
            <LoadingLabel>{t('desktop.memory.saving')}</LoadingLabel>
          ) : (
            t('desktop.memory.save')
          )}
        </button>
      </footer>
    </form>
  );
}
