import { FeedbackToast } from '../../ui/result-toast.js';
import { ContentFade } from '../../ui/content-fade.js';
import { OverlayPresence } from '../../ui/overlay-presence.js';
import { ConnectionDialog as Drawer } from './connection-dialog.js';
import { useEffect, useRef, useState } from 'react';
import * as Popover from '@radix-ui/react-popover';
import type {
  ChannelApplication,
  ChannelApplicationPage,
  ChannelPresentation,
  ChannelSettings,
} from '@hi-harness/contracts';
import { localizeChannelPresentation } from '@hi-harness/plugin-sdk/browser';
import { client } from '../../host/chat-client.js';
import { windowsHost } from '../../host/desktop-bridge.js';
import { nativeDesktop } from '../../host/native-channels.js';
import { ConnectionState } from './connection-progress.js';
import { ConnectionFlowDialog, usesConnectionFlowDialog } from './connection-flow-dialog.js';
import { LoadingLabel } from '../../ui/loading.js';
import { Icon } from '../../ui/components.js';
import { desktopLanguage, t } from '../../i18n/locale.js';
import { UiSearchField } from '../../ui/ui-search-field.js';

function Brand({
  presentation,
  banner = false,
}: {
  presentation: ChannelPresentation;
  banner?: boolean;
}) {
  const logo = (
    <span className="market-brand">
      {presentation.logo ? <img src={presentation.logo} alt="" /> : presentation.name.slice(0, 1)}
    </span>
  );
  return banner ? (
    <span className="market-art" aria-hidden="true">
      {presentation.logo && <img className="market-art-wash" src={presentation.logo} alt="" />}
      {logo}
    </span>
  ) : (
    logo
  );
}

export function ApplicationPicker({
  composioOnly = false,
  onClose,
  onChoose,
  resume,
  add,
}: {
  composioOnly?: boolean;
  onClose(): void;
  onChoose(app: ChannelApplication): boolean;
  resume?: (() => void) | undefined;
  add(app: ChannelApplication): Promise<void>;
}) {
  const [search, setSearch] = useState(''),
    [category, setCategory] = useState(''),
    [selected, setSelected] = useState<ChannelApplication>();
  const [page, setPage] = useState<ChannelApplicationPage>(),
    [catalog, setCatalog] = useState<ChannelApplicationPage>(),
    [error, setError] = useState(''),
    [connectError, setConnectError] = useState(''),
    [busy, setBusy] = useState(false),
    [more, setMore] = useState(false),
    [loading, setLoading] = useState(true),
    [revision, setRevision] = useState(0);
  const [offset, setOffset] = useState(0);
  const [categoriesOpen, setCategoriesOpen] = useState(false);
  const categoryTrigger = useRef<HTMLButtonElement>(null);
  const [categoryBoundary, setCategoryBoundary] = useState<HTMLElement | null>(null);
  const [categoryQuery, setCategoryQuery] = useState('');
  const generation = useRef(0);
  useEffect(() => {
    const refresh = () => setRevision((value) => value + 1);
    window.addEventListener('hh-plugins-changed', refresh);
    window.addEventListener('focus', refresh);
    return () => {
      window.removeEventListener('hh-plugins-changed', refresh);
      window.removeEventListener('focus', refresh);
    };
  }, []);
  useEffect(() => {
    const version = ++generation.current;

    setLoading(true);
    setMore(false);
    setError('');
    const timer = setTimeout(
      () => {
        void client.channelApplications({ search, category }).then(
          (next) => {
            if (generation.current !== version) return;
            setPage(next);
            setLoading(false);
            if (!search && !category) setCatalog(next);
            if (next.unavailable.length)
              setError(
                t(next.applications.length ? 'connection.catalogPartial' : 'market.loadFailed'),
              );
          },
          () => {
            if (generation.current === version) {
              setLoading(false);
              setError(t('market.loadFailed'));
            }
          },
        );
      },
      search ? 150 : 0,
    );
    return () => {
      clearTimeout(timer);
      generation.current++;
    };
  }, [search, category, revision]);
  async function loadMore() {
    if (!page?.nextCursor || more) return;
    const version = generation.current;
    setMore(true);
    try {
      const next = await client.channelApplications({ search, category, cursor: page.nextCursor });
      if (version !== generation.current) return;
      const seen = new Set(
        page.applications.map((a) => JSON.stringify([a.pluginId, a.applicationId])),
      );
      setPage({
        ...next,
        categories: page.categories,
        applications: [
          ...page.applications,
          ...next.applications.filter(
            (a) => !seen.has(JSON.stringify([a.pluginId, a.applicationId])),
          ),
        ],
      });
      if (next.unavailable.length) setError(t('connection.catalogPartial'));
    } catch {
      if (version === generation.current) setError(t('market.loadFailed'));
    } finally {
      if (version === generation.current) setMore(false);
    }
  }
  const visible = (app: ChannelApplication) =>
    (!composioOnly || app.pluginId === 'composio') &&
    (nativeDesktop || Boolean(windowsHost()) || !app.presentation.nativeOnly);
  const apps = page?.applications.filter(visible) ?? [];
  const featured = catalog?.applications.filter((app) => app.popular && visible(app)) ?? [];
  const categories = catalog?.categories ?? page?.categories ?? [];
  const popularCategories = new Set(
    featured.flatMap((app) => app.presentation.categories ?? []).map((c) => c.toLowerCase()),
  );
  const shortcuts = categories
    .filter((name) => popularCategories.has(name.toLowerCase()))
    .slice(0, 3);
  const filteredCategories = categories.filter((name) =>
    name.toLowerCase().includes(categoryQuery.trim().toLowerCase()),
  );
  const showFeatured = !search && !category && featured.length > 0;
  const visibleFeatured = showFeatured ? featured.slice(offset, offset + 3) : [];
  const key = (app: ChannelApplication) => JSON.stringify([app.pluginId, app.applicationId]);
  const featuredKeys = new Set(visibleFeatured.map(key));
  function card(app: ChannelApplication, banner = false) {
    const p = localizeChannelPresentation(app.presentation, desktopLanguage());
    return (
      <button
        className={banner ? 'market-card featured' : 'market-card'}
        key={key(app)}
        onClick={() => {
          const localized = { ...app, presentation: p };
          if (!onChoose(localized)) {
            setConnectError('');
            setSelected(localized);
          }
        }}
      >
        <Brand presentation={p} banner={banner} />
        <strong>{p.name}</strong>
        <small>{p.description}</small>
      </button>
    );
  }
  const compactConnection = selected && usesConnectionFlowDialog(selected.pluginId);
  const SelectedDialog = compactConnection ? ConnectionFlowDialog : Drawer;
  return (
    <>
      <Drawer
        title={composioOnly ? 'Composio' : t('settings.nav.connections')}
        className={composioOnly ? 'connector-market setup-market' : 'connector-market'}
        onClose={onClose}
      >
        <header className="market-heading">
          {composioOnly ? (
            <img className="setup-market-logo" src="./composio.svg" alt="" />
          ) : (
            <h2>{t('market.title')}</h2>
          )}
          <UiSearchField
            className="market-search"
            ariaLabel={t('settings.connections.searchApplications')}
            placeholder={t('settings.connections.searchApplications')}
            value={search}
            onChange={setSearch}
          />
        </header>
        <ContentFade changeKey={JSON.stringify([Boolean(page), error, offset, apps.map(key)])}>
          {showFeatured && (
            <section>
              <div className="market-section-heading">
                <h3>{t('market.popular')}</h3>
                {featured.length > 3 && (
                  <div className="market-arrows">
                    <button
                      aria-label={t('market.previous')}
                      disabled={offset === 0}
                      onClick={() => setOffset(Math.max(0, offset - 3))}
                    >
                      <Icon name="back" />
                    </button>
                    <button
                      aria-label={t('market.next')}
                      disabled={offset + 3 >= featured.length}
                      onClick={() => setOffset(Math.min(featured.length - 3, offset + 3))}
                    >
                      <Icon name="back" />
                    </button>
                  </div>
                )}
              </div>
              <div className="market-grid market-features">
                {visibleFeatured.map((app) => card(app, true))}
              </div>
            </section>
          )}
          <section>
            <div className="market-section-heading">
              <h3>{t(search ? 'market.results' : 'market.apps')}</h3>
            </div>
            <div className="market-filters" aria-label={t('market.category')} role="group">
              {['', ...shortcuts].map((c) => (
                <button
                  key={c}
                  className="market-chip"
                  aria-pressed={category === c}
                  onClick={() => setCategory(c)}
                >
                  {c || t('market.allCategories')}
                </button>
              ))}
              {categories.some((c) => !shortcuts.includes(c)) && (
                <Popover.Root
                  open={categoriesOpen}
                  onOpenChange={(open) => {
                    setCategoryQuery('');
                    setCategoryBoundary(
                      categoryTrigger.current?.closest<HTMLElement>('dialog, .settings-subpage') ??
                        null,
                    );
                    setCategoriesOpen(open);
                  }}
                >
                  <Popover.Trigger
                    ref={categoryTrigger}
                    className="market-chip"
                    aria-pressed={!!category && !shortcuts.includes(category)}
                  >
                    {category && !shortcuts.includes(category)
                      ? category
                      : t('market.moreCategories')}{' '}
                    <Icon name="chevron" />
                  </Popover.Trigger>
                  <Popover.Portal container={categoryBoundary}>
                    <Popover.Content
                      className="market-categories"
                      sideOffset={5}
                      collisionPadding={12}
                      collisionBoundary={categoryBoundary}
                      align="start"
                      aria-label={t('market.category')}
                      onEscapeKeyDown={(e) => {
                        e.preventDefault();
                        setCategoriesOpen(false);
                      }}
                    >
                      <UiSearchField
                        ariaLabel={t('market.findCategory')}
                        placeholder={t('market.findCategory')}
                        value={categoryQuery}
                        onChange={setCategoryQuery}
                      />
                      <div className="market-category-list">
                        {filteredCategories.map((c) => (
                          <button
                            key={c}
                            aria-pressed={c === category}
                            onClick={() => {
                              setCategory(c);
                              setCategoriesOpen(false);
                            }}
                          >
                            {c}
                          </button>
                        ))}
                        {!filteredCategories.length && <p>{t('market.noCategory')}</p>}
                      </div>
                    </Popover.Content>
                  </Popover.Portal>
                </Popover.Root>
              )}
            </div>
            <div className="market-grid">
              {apps.filter((a) => !featuredKeys.has(key(a))).map((a) => card(a))}
            </div>
            {loading && !page && !error && (
              <ConnectionState
                compact
                tone="busy"
                icon="search"
                title={t('settings.connections.findingApplications')}
              />
            )}
            {!loading && page && !apps.length && !error && (
              <ConnectionState
                compact
                icon="search"
                title={t(
                  search || category
                    ? 'settings.connections.noMatchingApplications'
                    : 'settings.connections.noAppsAreAvailableTo',
                )}
                {...(search || category ? { description: t('connection.noMatchHelp') } : {})}
              >
                {(search || category) && (
                  <button
                    className="pill"
                    onClick={() => {
                      setSearch('');
                      setCategory('');
                    }}
                  >
                    {t('connection.clear')}
                  </button>
                )}
              </ConnectionState>
            )}
            {error && (
              <ConnectionState compact tone="error" title={error}>
                <button className="pill" onClick={() => setRevision((n) => n + 1)}>
                  {t('market.retry')}
                </button>
              </ConnectionState>
            )}
            {page?.nextCursor && (
              <button className="pill market-more" disabled={more} onClick={() => void loadMore()}>
                {more ? <LoadingLabel>{t('market.more')}</LoadingLabel> : t('market.more')}
              </button>
            )}
          </section>
        </ContentFade>
      </Drawer>
      <OverlayPresence>
        {selected && (
          <SelectedDialog
            title={compactConnection ? selected.presentation.name : t('market.title')}
            className={compactConnection ? '' : 'connector-market'}
            onClose={() => setSelected(undefined)}
          >
            <ConnectionState
              app={selected.presentation}
              {...(busy
                ? { tone: 'busy' as const }
                : connectError
                  ? { tone: 'error' as const }
                  : {})}
              title={
                busy
                  ? t('connection.preparing', { app: selected.presentation.name })
                  : connectError
                    ? t('connection.failed', { app: selected.presentation.name })
                    : selected.presentation.name
              }
              description={
                busy
                  ? t('connection.preparingHelp')
                  : connectError || selected.presentation.description
              }
            >
              {resume ? (
                <button
                  className="pill"
                  onClick={() => {
                    setSelected(undefined);
                    resume();
                  }}
                >
                  {t('connection.resume')}
                </button>
              ) : (
                !busy && (
                  <button
                    className="pill primary"
                    onClick={async () => {
                      setBusy(true);
                      setConnectError('');
                      try {
                        await add(selected);
                        setSelected(undefined);
                      } catch {
                        setConnectError(t('market.connectFailed'));
                      } finally {
                        setBusy(false);
                      }
                    }}
                  >
                    {t(
                      connectError
                        ? 'settings.connections.retryConnection'
                        : 'settings.connections.connect',
                    )}
                  </button>
                )
              )}
            </ConnectionState>
          </SelectedDialog>
        )}
      </OverlayPresence>
    </>
  );
}

export function ConnectionSettings({
  id,
  onAdd,
  editable,
}: {
  id: string;
  onAdd?: () => void;
  editable: boolean;
}) {
  const [confirm, setConfirm] = useState(''),
    [showAll, setShowAll] = useState(false);
  const [settings, setSettings] = useState<ChannelSettings>(),
    [error, setError] = useState(''),
    [busy, setBusy] = useState(''),
    [actionError, setActionError] = useState(''),
    [refresh, setRefresh] = useState(0);
  const revision = useRef(0);
  useEffect(() => {
    let live = true;
    const read = async () => {
      const version = ++revision.current;
      try {
        const s = await client.channelSettings(id);
        if (live && version === revision.current) {
          setSettings(s);
          setError('');
        }
      } catch {
        if (live && version === revision.current) setError(t('market.statusFailed'));
      }
    };
    void read();
    const timer = setInterval(() => void read(), 5000);
    return () => {
      live = false;
      clearInterval(timer);
    };
  }, [id, refresh]);
  async function cancel(subId: string) {
    setBusy(subId);
    setActionError('');
    try {
      await client.configureChannel(id, { action: 'unsubscribe', id: subId });
      setConfirm('');
      revision.current++;
      setSettings(
        (current) =>
          current && {
            ...current,
            subscriptions: current.subscriptions.filter((s) => s.id !== subId),
          },
      );
      setRefresh((n) => n + 1);
    } catch {
      setActionError(t('market.cancelFailed'));
    } finally {
      setBusy('');
    }
  }
  return (
    <section className="market-subscriptions">
      <div className="market-section-heading">
        <h3>
          {t('market.subscriptions')}
          {settings && <small className="cap-total">{settings.subscriptions.length}</small>}
        </h3>
        {onAdd && (
          <button className="pill primary cap-add" onClick={onAdd}>
            {t('cap.add')}
          </button>
        )}
        {settings && !error && settings.listener !== 'idle' && (
          <p className="market-listener" role="status" data-listener={settings.listener}>
            {t(
              (
                {
                  idle: 'market.idle',
                  waiting: 'market.waiting',
                  receiving: 'market.received',
                  unavailable: 'market.unavailable',
                } as const
              )[settings.listener],
            )}
            {settings.listener === 'receiving' && settings.lastReceivedAt && (
              <time>{new Date(settings.lastReceivedAt).toLocaleTimeString(desktopLanguage())}</time>
            )}
          </p>
        )}
      </div>
      {error ? (
        <ConnectionState compact icon="bell" title={error} tone="error">
          <button
            className="pill"
            onClick={() => {
              setError('');
              setRefresh((n) => n + 1);
            }}
          >
            {t('market.retry')}
          </button>
        </ConnectionState>
      ) : !settings ? (
        <ConnectionState compact icon="bell" tone="busy" title={t('connection.subLoading')} />
      ) : (
        !settings.subscriptions.length &&
        settings.listener !== 'unavailable' && (
          <ConnectionState
            compact
            icon="bell"
            title={t('market.idle')}
            {...(onAdd ? { description: t('connection.noSubsHelp') } : {})}
          />
        )
      )}
      {settings && settings.subscriptions.length > 0 && (
        <div className="market-subscription-list">
          {(showAll ? settings.subscriptions : settings.subscriptions.slice(0, 4)).map((s) => (
            <div key={s.id}>
              <span>
                <strong>{s.label}</strong>
                {s.scope && <small>{s.scope}</small>}
              </span>
              {editable &&
                (confirm === s.id ? (
                  <div className="cap-confirm">
                    <span>{t('cap.cancelQuestion', { name: s.label })}</span>
                    <button className="pill" onClick={() => setConfirm('')}>
                      {t('cap.keep')}
                    </button>
                    <button className="pill" disabled={!!busy} onClick={() => void cancel(s.id)}>
                      {t('settings.connections.unsubscribe')}
                    </button>
                  </div>
                ) : (
                  <button className="pill" disabled={!!busy} onClick={() => setConfirm(s.id)}>
                    {busy === s.id ? (
                      <LoadingLabel>{t('connection.removing')}</LoadingLabel>
                    ) : (
                      t('settings.connections.unsubscribe')
                    )}
                  </button>
                ))}
            </div>
          ))}
          {settings.subscriptions.length > 4 && (
            <button
              className="cap-show-all"
              aria-expanded={showAll}
              onClick={() => setShowAll((v) => !v)}
            >
              {showAll ? t('cap.less') : t('cap.showAll', { n: settings.subscriptions.length })}
            </button>
          )}
        </div>
      )}
      {actionError && <FeedbackToast tone="danger">{actionError}</FeedbackToast>}
    </section>
  );
}
