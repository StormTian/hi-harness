import { FeedbackToast } from '../../../ui/result-toast.js';
import { OverlayPresence } from '../../../ui/overlay-presence.js';
import { t } from '../../../i18n/locale.js';
import { LoadingLabel } from '../../../ui/loading.js';
import { orderedReferences, referencePasteUrl, referenceToken } from './reference-draft.js';
import type { ReferenceComposerHandle } from './reference-composer.js';
import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent,
  type KeyboardEvent,
  type RefObject,
} from 'react';
import type {
  MessageReference,
  PreparedSessionReference,
  SessionReferenceSource,
} from '@hi-harness/contracts';
import { Icon } from '../../../ui/components.js';
import { ReferencePreview } from './reference-preview.js';
import { SessionReferenceLibrary } from './session-reference-library.js';
import { client } from '../../../host/chat-client.js';
import { desktopIdentity } from '../../../host/account-client.js';
import {
  createReferenceSessionReader,
  isSearchableReferenceSource,
  loadReferencePages,
  referenceGroups,
  referenceMenuLimit,
  type ReferencePage,
} from './session-reference-pages.js';
import './session-references.css';

type Mention = { start: number; end: number; query: string };
type ReferenceRequest = Parameters<typeof client.prepareReference>[0];
const referenceLimit = 4;

export function useSessionReferences(
  conversationId: string | undefined,
  profileId: string | undefined,
  draft: string,
  setDraft: (text: string) => void,
  storedReferences: PreparedSessionReference[],
  setReferences: (
    update: (previous: PreparedSessionReference[]) => PreparedSessionReference[],
  ) => void,
  input: RefObject<ReferenceComposerHandle | null>,
  prefix: string,
  disabled: boolean,
  onChooseFiles: () => void,
  onPrepare: () => void,
) {
  const [catalog, setSources] = useState<SessionReferenceSource[]>([]);
  const sources = useMemo(
    () =>
      catalog
        .filter((source) => !source.profileId || source.profileId === profileId)
        .sort((a, b) => Number(Boolean(b.profileId)) - Number(Boolean(a.profileId))),
    [catalog, profileId],
  );
  const hasSearchableSources = sources.some(isSearchableReferenceSource);
  const [preview, setPreview] = useState<MessageReference>();
  const references = orderedReferences(draft, storedReferences);
  const [menu, setMenu] = useState<Mention>();
  const menuOpen = Boolean(menu);
  const hasQuery = Boolean(menu?.query.trim());
  const menuElement = useRef<HTMLElement>(null);
  const [library, setLibrary] = useState<{ label: string; position: Mention; draft: string }>();
  const [pages, setPages] = useState<ReferencePage[]>([]);
  const groups = referenceGroups(pages);
  const [selected, setSelected] = useState<string>();
  const [pendingSources, setPendingSources] = useState<string[]>([]);
  const loading = pendingSources.length > 0;
  const [preparing, setPreparing] = useState(false);
  const canChooseFiles = !disabled && !preparing;
  const canClearQuery = hasSearchableSources && hasQuery && !disabled && !preparing;
  const [error, setError] = useState('');
  const [sourceError, setSourceError] = useState(false);
  const [sourceLoading, setSourceLoading] = useState(false);
  const sourceRequest = useRef<Promise<SessionReferenceSource[]> | undefined>(undefined);
  const sourceResult = useRef<SessionReferenceSource[] | undefined>(undefined);
  const generation = useRef(0);
  const [readSessions] = useState(() =>
    createReferenceSessionReader(client.referenceSessions, desktopIdentity),
  );
  function warmFirstPages(value: readonly SessionReferenceSource[]) {
    void loadReferencePages(
      value.filter((source) => !source.profileId && isSearchableReferenceSource(source)),
      '',
      readSessions,
    );
  }
  const live = useRef(true);
  const sessionVersion = useRef(0);
  function isCurrentSession(version: number) {
    return live.current && sessionVersion.current === version;
  }
  const preparation = useRef(0);
  const currentDraft = useRef(draft);
  currentDraft.current = draft;
  const listId = prefix + 'session-references';
  const fileOption = { id: listId + '-file', key: 'file', kind: 'file' as const };
  const groupOptions = groups.map((group, index) => {
    const groupId = listId + '-group-' + index;
    const sessions = group.items.slice(0, referenceMenuLimit).map((item, row) => ({
      id: groupId + '-session-' + row,
      key: JSON.stringify([item.source.id, item.id]),
      kind: 'session' as const,
      item,
    }));
    const more = {
      id: groupId + '-more',
      key: JSON.stringify(['more', group.label]),
      kind: 'more' as const,
      label: group.label,
    };
    const busy = group.pages.some((page) => pendingSources.includes(page.source.id));
    return { group, groupId, sessions, more, busy };
  });
  const options = [
    ...(canChooseFiles ? [fileOption] : []),
    ...(disabled || preparing
      ? []
      : groupOptions.flatMap(({ sessions, more }) => [...sessions, more])),
  ];
  const activeOption =
    options.find((option) => option.key === selected) ??
    (hasQuery ? options.find((option) => option.kind === 'session') : undefined);
  const activeId = activeOption?.id;
  useLayoutEffect(() => {
    if (menuOpen && activeId)
      document.getElementById(activeId)?.scrollIntoView({ block: 'nearest' });
  }, [menuOpen, activeId]);
  useEffect(() => {
    if (!menuOpen) return;
    const anchorSelector = `[aria-controls="${CSS.escape(listId)}"]`;
    function dismissOutside(event: Event) {
      const target = event.target;
      if (!(target instanceof Element) || menuElement.current?.contains(target)) return;
      if (!target.closest(anchorSelector)) setMenu(undefined);
    }
    document.addEventListener('pointerdown', dismissOutside, true);
    document.addEventListener('focusin', dismissOutside);
    return () => {
      document.removeEventListener('pointerdown', dismissOutside, true);
      document.removeEventListener('focusin', dismissOutside);
    };
  }, [menuOpen, listId]);
  const pendingCaret = useRef<{ draft: string; caret: number } | undefined>(undefined);
  function replaceDraft(next: string, caret: number) {
    pendingCaret.current = { draft: next, caret };
    setDraft(next);
  }
  useLayoutEffect(() => {
    const pending = pendingCaret.current;
    if (!pending || pending.draft !== draft || preparing) return;
    input.current?.focus();
    input.current?.setSelectionRange(pending.caret, pending.caret);
    pendingCaret.current = undefined;
  }, [draft, preparing]);
  function loadSources() {
    if (sourceResult.current) return Promise.resolve(sourceResult.current);
    if (sourceRequest.current) return sourceRequest.current;
    const identity = desktopIdentity();
    setSourceLoading(true);
    setSourceError(false);
    const request = client
      .referenceSources()
      .then((value) => {
        if (!live.current || desktopIdentity() !== identity) return [];
        sourceResult.current = value;
        setSources(value);
        return value;
      })
      .catch(() => {
        if (live.current && desktopIdentity() === identity) setSourceError(true);
        return [];
      })
      .finally(() => {
        if (sourceRequest.current === request) sourceRequest.current = undefined;
        if (live.current && desktopIdentity() === identity) setSourceLoading(false);
      });
    sourceRequest.current = request;
    return request;
  }
  useLayoutEffect(() => {
    live.current = true;
    sessionVersion.current++;
    pendingCaret.current = undefined;
    setPreparing(false);
    setMenu(undefined);
    setLibrary(undefined);
    setPreview(undefined);
    setError('');
    return () => {
      live.current = false;
      generation.current++;
      preparation.current++;
    };
  }, [conversationId, profileId]);
  useEffect(() => {
    const version = ++generation.current;
    const query = menu?.query.trim() ?? '';
    // URL-only sources still handle pasted links, but do not appear in the search menu.
    const searchable = sources.filter(isSearchableReferenceSource);
    setPages(
      menu
        ? searchable.map((source) => ({ source, items: [], nextCursor: undefined, failed: false }))
        : [],
    );
    setSelected(undefined);
    setError('');
    if (!menu || !searchable.length) {
      setPendingSources([]);
      return;
    }
    setPendingSources(searchable.map((source) => source.id));
    const timer = setTimeout(
      () => {
        void loadReferencePages(searchable, query, readSessions, undefined, (page) => {
          if (version !== generation.current) return;
          setPages((previous) =>
            previous.map((entry) => (entry.source.id === page.source.id ? page : entry)),
          );
          setPendingSources((previous) => previous.filter((id) => id !== page.source.id));
        });
      },
      query ? 120 : 0,
    );
    return () => {
      clearTimeout(timer);
      generation.current++;
    };
  }, [menu?.query, sources, menuOpen]);
  function changed(text: string, caret: number) {
    setReferences((existing) => existing.filter((ref) => text.includes(referenceToken(ref.id))));
    const match = /(?:^|\s)@([^@\n]*)$/.exec(text.slice(0, caret));
    setMenu(
      match ? { start: caret - match[1]!.length - 1, end: caret, query: match[1]! } : undefined,
    );
  }
  async function prepareReferences(
    values: readonly ReferenceRequest[],
    replace: Mention | undefined,
    deduplicate: boolean,
  ) {
    if (disabled || preparing || !values.length) return false;
    if (references.length + values.length > referenceLimit) {
      setError(t('desktop.sessionReferences.limit'));
      return false;
    }
    onPrepare();
    const session = sessionVersion.current;
    const version = ++preparation.current;
    const current = () => isCurrentSession(session) && version === preparation.current;
    const before = currentDraft.current;
    const position = replace ?? {
      start: input.current?.selectionStart ?? before.length,
      end: input.current?.selectionEnd ?? before.length,
    };
    setPreparing(true);
    setError('');
    try {
      const results = await Promise.all(values.map((value) => client.prepareReference(value)));
      if (!current() || currentDraft.current !== before) return false;
      const unique = [...new Map(results.map((ref) => [ref.id, ref])).values()];
      const additions = deduplicate
        ? unique.filter((ref) => !references.some((existing) => existing.id === ref.id))
        : unique;
      setReferences((existing) => [
        ...new Map([...existing, ...additions].map((ref) => [ref.id, ref])).values(),
      ]);
      const token = additions.map((ref) => referenceToken(ref.id) + ' ').join('');
      const next = before.slice(0, position.start) + token + before.slice(position.end);
      replaceDraft(next, position.start + token.length);
      setMenu(undefined);
      setLibrary(undefined);
      return true;
    } catch {
      if (current()) {
        setError(t('desktop.sessionReferences.loadFailed'));
        return false;
      }
    } finally {
      if (current()) setPreparing(false);
    }
  }
  const prepare = (value: ReferenceRequest, replace = menu) =>
    prepareReferences([value], replace, false);
  function closeLibrary() {
    preparation.current++;
    setPreparing(false);
    setLibrary(undefined);
    setError('');
    requestAnimationFrame(() => input.current?.focus());
  }
  function activate(option: (typeof options)[number]) {
    if (option.kind === 'more') {
      if (menu && !disabled && !preparing) {
        setLibrary({ label: option.label, position: menu, draft });
        setMenu(undefined);
      }
      return;
    }
    if (option.kind === 'session') {
      void prepare({ sourceId: option.item.source.id, id: option.item.id });
      return;
    }
    if (!menu || !canChooseFiles) return;
    replaceDraft(draft.slice(0, menu.start) + draft.slice(menu.end), menu.start);
    setMenu(undefined);
    onChooseFiles();
  }
  function clearQuery() {
    if (!menu || !canClearQuery) return;
    const caret = menu.start + 1;
    replaceDraft(draft.slice(0, caret) + draft.slice(menu.end), caret);
    setSelected(undefined);
    setMenu({ start: menu.start, end: caret, query: '' });
  }
  function keyDown(event: KeyboardEvent<HTMLElement>) {
    if (!menu || event.nativeEvent.isComposing) return false;
    if (event.key === 'Escape') {
      event.preventDefault();
      setMenu(undefined);
      return true;
    }
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      const currentIndex = activeOption ? options.indexOf(activeOption) : -1;
      const direction = event.key === 'ArrowDown' ? 1 : -1;
      const nextIndex =
        currentIndex < 0 ? (direction > 0 ? 0 : options.length - 1) : currentIndex + direction;
      const next = options[nextIndex];
      if (next) setSelected(next.key);
      return true;
    }
    if (event.key === 'Enter' && !event.metaKey && !event.ctrlKey && !event.shiftKey) {
      event.preventDefault();
      if (activeOption) activate(activeOption);
      return true;
    }
    return false;
  }
  function paste(event: ClipboardEvent<HTMLDivElement>) {
    const pasted = event.clipboardData.getData('text/plain');
    const start = input.current?.selectionStart ?? draft.length;
    const end = input.current?.selectionEnd ?? start;
    const mention = menu && start === end && menu.end === start && !menu.query.trim() ? menu : null;
    const url = referencePasteUrl(draft, pasted, start, end);
    if (!url) return;
    if (disabled) return;
    const session = sessionVersion.current;
    const source = sources.find((item) => item.urlOrigins?.includes(url.origin));
    if (!source) {
      if (sourceResult.current) return;
      event.preventDefault();
      const plain = draft.slice(0, start) + pasted + draft.slice(end);
      replaceDraft(plain, start + pasted.length);
      setMenu(undefined);
      void loadSources().then((available) => {
        if (!isCurrentSession(session) || currentDraft.current !== plain) return;
        const match = available.find((item) => item.urlOrigins?.includes(url.origin));
        if (match)
          void prepare(
            { sourceId: match.id, url: url.text },
            { start: mention?.start ?? start, end: start + pasted.length, query: '' },
          ).then((prepared) => {
            if (!prepared && isCurrentSession(session) && currentDraft.current === plain)
              setError('');
          });
      });
      return;
    }
    event.preventDefault();
    const before = currentDraft.current;
    void prepare({ sourceId: source.id, url: url.text }, mention ?? { start, end, query: '' }).then(
      (prepared) => {
        if (prepared !== false || !isCurrentSession(session) || currentDraft.current !== before)
          return;
        const next = before.slice(0, start) + pasted + before.slice(end);
        replaceDraft(next, start + pasted.length);
        setMenu(undefined);
        setError('');
      },
    );
  }
  const showSources = hasSearchableSources || sourceError || sourceLoading;
  const panel = (
    <>
      <OverlayPresence>
        {library && (
          <SessionReferenceLibrary
            sources={sources}
            initialLabel={library.label}
            initialQuery={library.position.query}
            readSessions={readSessions}
            readProjects={client.referenceProjects}
            limit={Math.max(0, referenceLimit - references.length)}
            busy={preparing}
            error={error}
            onClose={closeLibrary}
            onInsert={(values) => {
              if (currentDraft.current !== library.draft) {
                setError(t('desktop.sessionReferences.draftChanged'));
                return;
              }
              void prepareReferences(values, library.position, true);
            }}
          />
        )}
      </OverlayPresence>
      <OverlayPresence>
        {preview && (
          <ReferencePreview
            key={preview.id}
            reference={preview}
            onClose={() => setPreview(undefined)}
          />
        )}
      </OverlayPresence>
      {!library && (error || preparing) && (
        <>
          {error ? (
            <FeedbackToast tone="danger">{error}</FeedbackToast>
          ) : (
            <p className="chat-reference-status" role="status">
              <LoadingLabel>{t('desktop.sessionReferences.loadingChat')}</LoadingLabel>
            </p>
          )}
        </>
      )}
      <OverlayPresence>
        {menu && (
          <section
            ref={menuElement}
            data-overlay-surface
            data-upload-only={showSources ? undefined : ''}
            className="chat-reference-menu"
            aria-label={t('desktop.sessionReferences.addContext')}
            onKeyDown={(event) => {
              if (event.key !== 'Escape' || !keyDown(event)) return;
              event.stopPropagation();
              input.current?.focus();
            }}
          >
            {hasSearchableSources && (
              <header>
                <div className="chat-reference-menu-label">
                  <strong>{t('desktop.sessionReferences.addContext')}</strong>
                  <span>
                    {t(
                      sources.some((source) => source.urlOrigins?.length)
                        ? 'desktop.sessionReferences.enterKeywordsOrPasteLink'
                        : 'desktop.sessionReferences.enterKeywords',
                    )}
                  </span>
                </div>
                {canClearQuery && (
                  <button
                    type="button"
                    aria-label={t('desktop.sessionReferences.clearSearch')}
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={clearQuery}
                  >
                    {t('desktop.sessionReferences.clear')}
                  </button>
                )}
              </header>
            )}
            <div
              role="listbox"
              aria-label={t('desktop.sessionReferences.addFilesOrChatReferences')}
              id={listId}
            >
              <div className="chat-reference-options chat-reference-file-row">
                <button
                  type="button"
                  role="option"
                  id={fileOption.id}
                  aria-selected={activeId === fileOption.id}
                  disabled={!canChooseFiles}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => activate(fileOption)}
                >
                  <Icon name="paperclip" />
                  <span>{t('desktop.sessionReferences.upload')}</span>
                </button>
              </div>
              {showSources && (
                <div className="chat-reference-list" aria-busy={loading}>
                  {groupOptions.map(({ group, groupId, sessions, more, busy }) => {
                    const failed = group.pages.some((page) => page.failed);
                    return (
                      <div
                        className="chat-reference-group"
                        role="group"
                        aria-labelledby={groupId}
                        key={group.label}
                      >
                        <div className="chat-reference-group-heading">
                          <strong id={groupId}>{group.label}</strong>
                          {busy && (
                            <small role="status">
                              <LoadingLabel>
                                {menu.query.trim()
                                  ? t('desktop.sessionReferences.searching')
                                  : t('desktop.sessionReferences.loading')}
                              </LoadingLabel>
                            </small>
                          )}
                        </div>
                        <div className="chat-reference-options">
                          {sessions.map((option) => {
                            const { item } = option;
                            return (
                              <button
                                type="button"
                                role="option"
                                aria-selected={activeId === option.id}
                                disabled={disabled || preparing}
                                id={option.id}
                                key={option.key}
                                onMouseDown={(event) => event.preventDefault()}
                                onClick={() => activate(option)}
                              >
                                {item.source.iconUrl && (
                                  <img
                                    className="chat-reference-icon"
                                    src={item.source.iconUrl}
                                    alt=""
                                    aria-hidden="true"
                                  />
                                )}
                                <span data-ui-tooltip={item.title}>{item.title}</span>
                              </button>
                            );
                          })}
                          {failed && (
                            <FeedbackToast tone="danger">
                              {group.items.length
                                ? t('desktop.sessionReferences.partialFailure')
                                : t('desktop.sessionReferences.unavailable')}
                            </FeedbackToast>
                          )}
                          {!group.items.length && !busy && !failed && (
                            <p>{t('desktop.sessionReferences.noMatches')}</p>
                          )}
                        </div>
                        <div
                          className="chat-reference-options chat-reference-more"
                          role="presentation"
                        >
                          <button
                            type="button"
                            role="option"
                            id={more.id}
                            aria-selected={activeId === more.id}
                            aria-label={t('desktop.sessionReferences.moreSource', {
                              source: String(group.label),
                            })}
                            aria-haspopup="dialog"
                            disabled={disabled || preparing}
                            onMouseDown={(event) => event.preventDefault()}
                            onClick={() => activate(more)}
                          >
                            <span>{t('desktop.sessionReferences.moreChats')}</span>
                            <Icon name="chevron" />
                          </button>
                        </div>
                      </div>
                    );
                  })}
                  {!groups.length && (sourceError || sourceLoading) && (
                    <>
                      {sourceError ? (
                        <FeedbackToast tone="danger">
                          {t('desktop.sessionReferences.sourcesFailed')}
                        </FeedbackToast>
                      ) : (
                        <p role="status">
                          <LoadingLabel>
                            {t('desktop.sessionReferences.loadingSources')}
                          </LoadingLabel>
                        </p>
                      )}
                    </>
                  )}
                </div>
              )}
            </div>
          </section>
        )}
      </OverlayPresence>
    </>
  );
  return {
    preview: setPreview,
    sources,
    references,
    preparing,
    changed,
    keyDown,
    paste,
    panel,
    inputProps: {
      onFocus: () => {
        void loadSources().then((available) => {
          if (live.current) warmFirstPages(available);
        });
      },
      'aria-expanded': Boolean(menu),
      'aria-controls': menu ? listId : undefined,
      'aria-activedescendant': menu ? activeId : undefined,
      'aria-autocomplete': 'list' as const,
    },
    clear: () => {
      pendingCaret.current = undefined;
      preparation.current++;
      setPreparing(false);
      setReferences(() => []);
      setMenu(undefined);
      setLibrary(undefined);
      setError('');
    },
    closePicker: () => setMenu(undefined),
    openPicker: () => {
      if (menu) {
        setMenu(undefined);
        return;
      }
      const caret = input.current?.selectionStart ?? draft.length;
      if (/(?:^|\s)@$/.test(draft.slice(0, caret))) {
        input.current?.focus();
        changed(draft, caret);
        return;
      }
      const token = (caret > 0 && !/\s/.test(draft[caret - 1]!) ? ' ' : '') + '@';
      const next = draft.slice(0, caret) + token + draft.slice(caret);
      replaceDraft(next, caret + token.length);
      changed(next, caret + token.length);
    },
  };
}
