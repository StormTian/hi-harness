import { FeedbackToast } from '../../ui/result-toast.js';
import { ConnectionDialog as Drawer } from './connection-dialog.js';
import { useEffect, useRef, useState } from 'react';
import type { ChannelCapability, ChannelConnectionView, Page } from '@hi-harness/contracts';
import { client } from '../../host/chat-client.js';
import { Icon } from '../../ui/components.js';
import { dingTalkToolPage } from './dingtalk-tool-directory.js';
import { EventForm, readableName } from './channel-event-form.js';
import { LoadingLabel } from '../../ui/loading.js';
import { t, useDesktopLanguage } from '../../i18n/locale.js';
import { UiSearchField } from '../../ui/ui-search-field.js';

const pageSize = 6;

export function CapabilityDirectory({
  connection,
  kind,
  close,
  created,
}: {
  connection: ChannelConnectionView;
  kind: 'tools' | 'events';
  close: () => void;
  created: () => void;
}) {
  const [input, setInput] = useState(''),
    [query, setQuery] = useState('');
  const [cursors, setCursors] = useState<string[]>([]),
    [previousCounts, setPreviousCounts] = useState<number[]>([]);
  const [eventId, setEventId] = useState(''),
    [result, setResult] = useState<Page<ChannelCapability>>();
  const [definition, setDefinition] = useState<ChannelCapability>();
  const [error, setError] = useState(false),
    [retry, setRetry] = useState(0);
  const search = useRef<HTMLInputElement>(null),
    scroll = useRef<HTMLDivElement>(null);
  const cursor = cursors.at(-1),
    id = connection.connectionId;
  const prefix = connection.applicationId ?? connection.pluginId;
  const locale = useDesktopLanguage();
  const events = kind === 'events';
  const localTools = !events && connection.pluginId === 'dingtalk';
  const remoteQuery = localTools ? '' : query;
  const remoteCursor = localTools ? undefined : cursor;
  const start = previousCounts.reduce((n, v) => n + v, 0);
  const page =
    localTools && result ? dingTalkToolPage(result.items, query, start, pageSize) : result;
  const title = t(events ? 'cap.events' : 'cap.tools');
  useEffect(() => {
    const timer = setTimeout(() => {
      setQuery(input.trim());
      setCursors([]);
      setPreviousCounts([]);
    }, 200);
    return () => clearTimeout(timer);
  }, [input, locale]);
  useEffect(() => {
    let live = true;
    setError(false);
    if (eventId) setDefinition(undefined);
    else setResult(undefined);
    async function load(): Promise<Page<ChannelCapability>> {
      if (eventId) return client.channelCapabilities(id, { kind, id: eventId });
      if (!localTools)
        return client.channelCapabilities(id, {
          kind,
          query: remoteQuery,
          limit: pageSize,
          ...(remoteCursor && { cursor: remoteCursor }),
        });
      // 按界面语言检索前先读取此账号可见的钉钉工具，再按翻译后的名称和说明分页。
      const items: ChannelCapability[] = [];
      let nextCursor: string | undefined;
      do {
        const batch = await client.channelCapabilities(id, {
          kind,
          limit: 50,
          ...(nextCursor && { cursor: nextCursor }),
        });
        items.push(...batch.items);
        nextCursor = batch.nextCursor;
      } while (live && nextCursor);
      return { items };
    }
    void load().then(
      (next) => {
        if (!live) return;
        if (eventId) {
          const exact = next.items.find((i) => i.id === eventId);
          if (!exact) setError(true);
          else setDefinition(exact);
        } else setResult(next);
      },
      () => {
        if (live) setError(true);
      },
    );
    return () => {
      live = false;
    };
  }, [id, kind, localTools, eventId, remoteQuery, remoteCursor, retry]);
  useEffect(() => {
    scroll.current?.scrollTo(0, 0);
  }, [query, cursor, localTools]);
  useEffect(() => {
    const field = search.current;
    const dialog = field?.closest('dialog');
    if (eventId || !field || !dialog) return;
    function focusSearch(event: KeyboardEvent) {
      if (
        event.key !== '/' ||
        event.metaKey ||
        event.ctrlKey ||
        event.altKey ||
        event.isComposing ||
        event.defaultPrevented
      )
        return;
      const target = event.target;
      if (!(target instanceof HTMLElement) || target.isContentEditable) return;
      if (target !== document.body && target.closest('dialog') !== dialog) return;
      if (target.closest('input, textarea, select')) return;
      field?.focus();
      if (document.activeElement === field) event.preventDefault();
    }
    document.addEventListener('keydown', focusSearch, true);
    return () => document.removeEventListener('keydown', focusSearch, true);
  }, [eventId]);
  function back() {
    if (eventId) {
      setEventId('');
      setDefinition(undefined);
    } else close();
  }
  const account = (
    <span className="cap-account">
      {connection.presentation.logo && <img alt="" src={connection.presentation.logo} />}{' '}
      {connection.presentation.name}
      {connection.account && <span>{connection.account}</span>}
    </span>
  );
  return (
    <Drawer className="cap-directory" title={connection.presentation.name} onClose={back}>
      <div className="cap-frame">
        {!eventId && (
          <>
            <header className="cap-title">
              <h2>{title}</h2>
              {account}
            </header>
            <div className="cap-search">
              <UiSearchField
                ref={search}
                value={input}
                maxLength={500}
                ariaLabel={title}
                placeholder={t(events ? 'cap.findEvents' : 'cap.findTools')}
                onChange={setInput}
              />
              <kbd>/</kbd>
            </div>
          </>
        )}
        {eventId && <header className="cap-form-context">{account}</header>}
        {error ? (
          <FeedbackToast
            tone="danger"
            timeout={0}
            action={{
              children: t('market.retry'),
              onPress: () => setRetry((n) => n + 1),
            }}
          >
            {t('cap.loadFailed')}
          </FeedbackToast>
        ) : eventId ? (
          definition ? (
            <EventForm
              key={eventId}
              id={id}
              event={definition}
              app={prefix}
              back={back}
              done={created}
            />
          ) : (
            <p role="status">
              <LoadingLabel>{t('cap.loading')}</LoadingLabel>
            </p>
          )
        ) : !page || query !== input.trim() ? (
          <p role="status">
            <LoadingLabel>{t('cap.loading')}</LoadingLabel>
          </p>
        ) : (
          <div className="cap-scroll" ref={scroll}>
            {!page.items.length ? (
              <div className="cap-empty">
                <Icon name="search" />
                <h3>{t(query ? 'cap.noResults' : events ? 'cap.noEvents' : 'cap.noTools')}</h3>
                {query && <p>{t('connection.noMatchHelp')}</p>}
              </div>
            ) : (
              <div className="cap-list">
                {page.items.map((item) => {
                  const description = item.description
                    .trim()
                    .split(/\n\s*\n|;\s+|(?<=[.!?])\s+(?=[A-Z])/)[0];
                  const text = (
                    <span>
                      <strong>{readableName(item.id, item.name, prefix)}</strong>
                      <small>{description}</small>
                    </span>
                  );
                  return events ? (
                    <button
                      key={item.id}
                      onClick={() => {
                        setDefinition(undefined);
                        setEventId(item.id);
                      }}
                    >
                      {text}
                      <Icon name="back" />
                    </button>
                  ) : (
                    <div key={item.id}>{text}</div>
                  );
                })}
              </div>
            )}
            {(page.items.length > 0 || cursors.length > 0) && (
              <footer className="cap-pager">
                <span>
                  {page.items.length
                    ? t(events ? 'cap.eventRange' : 'cap.toolRange', {
                        first: start + 1,
                        last: start + page.items.length,
                      })
                    : ''}
                </span>
                <div>
                  <button
                    aria-label={t('cap.prev')}
                    disabled={!cursors.length}
                    onClick={() => {
                      setCursors((v) => v.slice(0, -1));
                      setPreviousCounts((v) => v.slice(0, -1));
                    }}
                  >
                    <Icon name="back" />
                  </button>
                  <button
                    aria-label={t('cap.next')}
                    disabled={!page.nextCursor}
                    onClick={() => {
                      if (page.nextCursor) {
                        setCursors((v) => [...v, page.nextCursor!]);
                        setPreviousCounts((v) => [...v, page.items.length]);
                      }
                    }}
                  >
                    <Icon name="back" />
                  </button>
                </div>
              </footer>
            )}
          </div>
        )}
      </div>
    </Drawer>
  );
}
