import { findScrollParent } from '../../ui/scroll-loader.js';
import { createPortal } from 'react-dom';
import { useVisibleReceipts } from '../../host/use-visible-receipts.js';
import { FeedbackToast } from '../../ui/result-toast.js';
import { OverlayPresence } from '../../ui/overlay-presence.js';
import { desktopLanguage, t, useDesktopLanguage } from '../../i18n/locale.js';
import { LoadingLabel } from '../../ui/loading.js';
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import {
  dataScopeKey,
  type ArtifactPreview,
  type DataScope,
  type GoalUpdate,
  type GoalUpdateV2Attachment,
  type GoalUpdateV2Detail,
  type GoalUpdateV2FeedItem,
  type ProgressCard,
  type ProgressInlineImageRef,
  type ProgressKind,
} from '@hi-harness/contracts';
import { client } from '../../host/chat-client.js';
import { desktopIdentity } from '../../host/account-client.js';
import { Button } from '@heroui/react/button';
import { Tabs } from '@heroui/react/tabs';
import { Icon, Drawer } from '../../ui/components.js';
import { UiEmptyState } from '../../ui/ui-empty-state.js';
import { MessageMarkdown } from '../chat/messages/message-markdown.js';
import { ArtifactPreviewContent } from '../chat/cards/artifact-cards.js';
import { EvidenceLinks } from '../chat/followup-links.js';
import { mergeIncrementalUpdates, mergeUpdates } from './goal-updates-state.js';
import './goal-updates-grid.css';

// Card-level cover cache avoids flicker across 4s polling; failures are NEVER cached permanently,
// and detail modals always re-verify live images on every open.
const cardCoverCache = new Map<string, string>();
const cardCoverPending = new Map<string, Promise<string | null>>();
const coverCacheListeners = new Map<string, Set<(url: string | null) => void>>();
let cardCoverBytes = 0;

function notifyCoverCache(key: string, url: string | null) {
  const listeners = coverCacheListeners.get(key);
  if (!listeners) return;
  for (const listener of listeners) listener(url);
}

function cacheCardCover(key: string, dataUrl: string) {
  if (dataUrl.length > 14_000_000) return;
  const existing = cardCoverCache.get(key);
  if (existing) {
    cardCoverBytes -= existing.length;
    cardCoverCache.delete(key);
  }
  while (cardCoverCache.size >= 24 || cardCoverBytes + dataUrl.length > 20_000_000) {
    const oldest = cardCoverCache.keys().next().value;
    if (!oldest) break;
    cardCoverBytes -= cardCoverCache.get(oldest)?.length ?? 0;
    cardCoverCache.delete(oldest);
  }
  cardCoverCache.set(key, dataUrl);
  cardCoverBytes += dataUrl.length;
  notifyCoverCache(key, dataUrl);
}

function invalidateCardCover(key: string) {
  const existing = cardCoverCache.get(key);
  if (existing) {
    cardCoverBytes -= existing.length;
    cardCoverCache.delete(key);
  }
  notifyCoverCache(key, null);
}

function loadCardCover(updateId: string): Promise<string | null> {
  const identity = desktopIdentity() ?? '';
  const key = `cover:${identity}:${updateId}`;
  const cached = cardCoverCache.get(key);
  if (cached) return Promise.resolve(cached);
  const inflight = cardCoverPending.get(key);
  if (inflight) return inflight;
  const request = client
    .goalUpdateCover(updateId)
    .then((res) => {
      if ((desktopIdentity() ?? '') !== identity) return null;
      const url = `data:${res.mimeType};base64,${res.base64}`;
      cacheCardCover(key, url);
      return url;
    })
    .catch(() => null)
    .finally(() => {
      cardCoverPending.delete(key);
    });
  cardCoverPending.set(key, request);
  return request;
}

export function useCardCover(
  updateId: string,
  hasCover: boolean,
): { src?: string; failed: boolean } {
  const identity = desktopIdentity() ?? '';
  const key = `cover:${identity}:${updateId}`;
  const cached = hasCover ? cardCoverCache.get(key) : undefined;
  const [state, setState] = useState<{ key: string; src?: string; failed: boolean }>({
    key,
    ...(cached ? { src: cached } : {}),
    failed: false,
  });

  useEffect(() => {
    if (!hasCover) {
      setState((current) => (current.src ? { key, failed: false } : current));
      return;
    }
    let listeners = coverCacheListeners.get(key);
    if (!listeners) {
      listeners = new Set();
      coverCacheListeners.set(key, listeners);
    }
    const onUpdate = (url: string | null) => {
      setState(url ? { key, src: url, failed: false } : { key, failed: true });
    };
    listeners.add(onUpdate);
    if (cardCoverCache.has(key)) {
      setState({ key, src: cardCoverCache.get(key)!, failed: false });
      return () => {
        listeners.delete(onUpdate);
        if (listeners.size === 0) coverCacheListeners.delete(key);
      };
    }
    let active = true;
    void loadCardCover(updateId).then((url) => {
      if (!active) return;
      setState(url ? { key, src: url, failed: false } : { key, failed: true });
    });
    return () => {
      active = false;
      listeners.delete(onUpdate);
      if (listeners.size === 0) coverCacheListeners.delete(key);
    };
  }, [hasCover, key, updateId]);

  if (!hasCover) return { failed: false };
  if (cached) return { src: cached, failed: false };
  if (state.key === key) return { ...(state.src ? { src: state.src } : {}), failed: state.failed };
  return { failed: false };
}

/** Detail cover re-verifies on every modal open so recovery or source removal reflects immediately. */
function ZoomableUpdateImage({
  src,
  alt,
  inline = false,
  onError,
}: {
  src: string;
  alt: string;
  inline?: boolean;
  onError(): void;
}) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button
        type="button"
        className={inline ? 'progress-inline-image' : 'update-detail-cover'}
        aria-haspopup="dialog"
        aria-label={t('desktop.attachments.openImagePreview', { name: alt })}
        onClick={() => setOpen(true)}
      >
        <img
          src={src}
          alt={alt}
          referrerPolicy="no-referrer"
          loading={inline ? 'lazy' : 'eager'}
          onError={onError}
        />
        <Icon name="zoom-in" />
      </button>
      {createPortal(
        <OverlayPresence>
          {open && (
            <Drawer
              placement="center"
              className="prd-dialog progress-image-dialog"
              title={alt}
              onClose={() => setOpen(false)}
            >
              <img
                className="progress-original"
                src={src}
                alt={alt}
                referrerPolicy="no-referrer"
                onError={onError}
              />
            </Drawer>
          )}
        </OverlayPresence>,
        document.body,
      )}
    </>
  );
}

function DetailCoverImage({
  updateId,
  alt,
  openSession,
}: {
  updateId: string;
  alt: string;
  openSession: number;
}) {
  const [state, setState] = useState<{ status: 'loading' | 'ready' | 'failed'; src?: string }>({
    status: 'loading',
  });
  useEffect(() => {
    let active = true;
    const identity = desktopIdentity() ?? '';
    setState({ status: 'loading' });
    void client
      .goalUpdateCover(updateId)
      .then((res) => {
        if (!active || (desktopIdentity() ?? '') !== identity) return;
        const url = `data:${res.mimeType};base64,${res.base64}`;
        cacheCardCover(`cover:${identity}:${updateId}`, url);
        setState({ status: 'ready', src: url });
      })
      .catch(() => {
        if (!active) return;
        invalidateCardCover(`cover:${identity}:${updateId}`);
        setState({ status: 'failed' });
      });
    return () => {
      active = false;
    };
  }, [updateId, openSession]);

  if (state.status === 'failed') {
    const label = alt.trim() || t('desktop.goal.inlineImageLabel');
    return (
      <p className="progress-inline-image-fallback" role="img" aria-label={label}>
        {t('desktop.goal.coverImageUnavailable', { alt: label })}
      </p>
    );
  }
  if (state.status !== 'ready' || !state.src) return null;
  return (
    <ZoomableUpdateImage
      src={state.src}
      alt={alt}
      onError={() => {
        invalidateCardCover(`cover:${desktopIdentity() ?? ''}:${updateId}`);
        setState({ status: 'failed' });
      }}
    />
  );
}

/**
 * Strictly bound to the currently open detail (`detailId`) and its server-projected `inlineImages`.
 * Never treats arbitrary `/v1/...` or local filesystem paths as fetchable URLs; always re-verifies on reopen.
 */
function ProgressInlineImage({
  detailId,
  inlineImages,
  openSession,
  src,
  alt,
}: {
  detailId: string;
  inlineImages: readonly ProgressInlineImageRef[];
  openSession: number;
  src: string;
  alt: string;
}) {
  const fallbackText = alt.trim() || t('desktop.goal.inlineImageLabel');
  const matchedNode = src ? inlineImages.find((item) => item.url === src) : undefined;
  const isRemote = !matchedNode && /^https?:\/\//i.test(src);

  const [state, setState] = useState<{ status: 'loading' | 'ready' | 'failed'; src?: string }>(
    () => ({
      status: matchedNode && matchedNode.available ? 'loading' : 'failed',
    }),
  );
  const [remoteFailed, setRemoteFailed] = useState(false);

  useEffect(() => {
    if (!matchedNode || !matchedNode.available) {
      setState({ status: 'failed' });
      return;
    }
    let active = true;
    const identity = desktopIdentity() ?? '';
    setState({ status: 'loading' });
    void client
      .goalUpdateInlineImage(detailId, matchedNode.index)
      .then((res) => {
        if (!active || (desktopIdentity() ?? '') !== identity) return;
        setState({ status: 'ready', src: `data:${res.mimeType};base64,${res.base64}` });
      })
      .catch(() => {
        if (active) setState({ status: 'failed' });
      });
    return () => {
      active = false;
    };
  }, [detailId, matchedNode?.index, matchedNode?.available, openSession]);

  if (matchedNode) {
    if (state.status === 'ready' && state.src) {
      return (
        <ZoomableUpdateImage
          inline
          src={state.src}
          alt={fallbackText}
          onError={() => setState({ status: 'failed' })}
        />
      );
    }
    if (state.status === 'loading') {
      return (
        <span className="progress-inline-image-loading" role="status">
          {fallbackText}
        </span>
      );
    }
    return (
      <span className="progress-inline-image-fallback" role="img" aria-label={fallbackText}>
        {t('desktop.goal.inlineImageFallback', { alt: fallbackText })}
      </span>
    );
  }

  if (isRemote && !remoteFailed) {
    return (
      <ZoomableUpdateImage
        inline
        src={src}
        alt={fallbackText}
        onError={() => setRemoteFailed(true)}
      />
    );
  }

  return (
    <span className="progress-inline-image-fallback" role="img" aria-label={fallbackText}>
      {t('desktop.goal.inlineImageFallback', { alt: fallbackText })}
    </span>
  );
}

/** Controlled Markdown body renderer shared with Goal timeline detail so local image paths never render raw. */
export function ProgressMarkdownBody({
  progressId,
  content,
}: {
  progressId: string;
  content: string;
}) {
  const [openSession] = useState(() => Date.now());
  const prefix = `/v1/goal-updates/v2/items/${encodeURIComponent(progressId)}/inline-images/`;
  const renderImage = useCallback(
    (src: string, alt: string) => {
      const inlineImages: ProgressInlineImageRef[] = [];
      if (src.startsWith(prefix)) {
        const suffix = src.slice(prefix.length);
        if (/^(?:0|[1-9]\d*)$/.test(suffix)) {
          inlineImages.push({ index: Number(suffix), url: src, alt, available: true });
        }
      }
      return (
        <ProgressInlineImage
          detailId={progressId}
          inlineImages={inlineImages}
          openSession={openSession}
          src={src}
          alt={alt}
        />
      );
    },
    [progressId, prefix, openSession],
  );
  return <MessageMarkdown text={content} renderImage={renderImage} />;
}

function splitFilename(filename: string): { stem: string; ext: string } {
  const dot = filename.lastIndexOf('.');
  if (dot <= 0 || dot === filename.length - 1 || filename.length - dot > 10) {
    return { stem: filename, ext: '' };
  }
  return { stem: filename.slice(0, dot), ext: filename.slice(dot) };
}

function formatByteSize(bytes: number | undefined): string | undefined {
  if (bytes === undefined || !Number.isFinite(bytes) || bytes < 0) return undefined;
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function AttachmentFileName({ filename, suffix }: { filename: string; suffix?: string }) {
  const { stem, ext } = splitFilename(filename);
  return (
    <span className="update-attachment-name">
      <span className="update-attachment-stem">{stem}</span>
      {ext && <span className="update-attachment-ext">{ext}</span>}
      {suffix && <span className="update-attachment-ext">{suffix}</span>}
    </span>
  );
}

export function GoalSourceIcon() {
  return (
    <svg
      className="update-goal-icon"
      viewBox="0 0 16 16"
      width="14"
      height="14"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.4"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <circle cx="8" cy="8" r="5.5" strokeDasharray="24 7" strokeDashoffset="-4" />
      <circle cx="8" cy="8" r="2.75" />
      <path d="M8 8l4.5-4.5" />
      <path d="M10.2 3.5h2.3v2.3" />
    </svg>
  );
}

function localTimezone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
}

function localDayKey(date: Date): string {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

export function formatDayDividerLabel(date: Date): string {
  const now = new Date();
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const startOfDate = new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
  const diffDays = Math.round((startOfToday - startOfDate) / 86_400_000);
  if (diffDays === 0) return t('desktop.goal.today');
  if (diffDays === 1) return t('desktop.goal.yesterday');
  const sameYear = date.getFullYear() === now.getFullYear();
  const locale = desktopLanguage().toLowerCase().startsWith('en') ? 'en-US' : 'zh-CN';
  return date.toLocaleDateString(locale, {
    ...(sameYear ? {} : { year: 'numeric' }),
    month: 'short',
    day: 'numeric',
    weekday: 'short',
  });
}

export function groupUpdatesByLocalDay(items: readonly GoalUpdateV2FeedItem[]) {
  const groups: Array<{ dayKey: string; label: string; items: GoalUpdateV2FeedItem[] }> = [];
  const byKey = new Map<string, { dayKey: string; label: string; items: GoalUpdateV2FeedItem[] }>();
  for (const item of items) {
    const date = new Date(item.publishedAt);
    const dayKey = localDayKey(date);
    let group = byKey.get(dayKey);
    if (!group) {
      group = { dayKey, label: formatDayDividerLabel(date), items: [] };
      byKey.set(dayKey, group);
      groups.push(group);
    }
    group.items.push(item);
  }
  return groups;
}

export function kindLabel(kind: ProgressKind) {
  if (kind === 'risk') return t('desktop.goal.kindRisk');
  if (kind === 'insight') return t('desktop.goal.kindInsight');
  return t('desktop.goal.kindUpdate');
}

export function ProgressKindLabel({ kind }: { kind: ProgressKind }) {
  return <span className={'progress-kind is-' + kind}>{kindLabel(kind)}</span>;
}

function readUpdateIds(key: string): Set<string> {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(key) ?? '[]');
    if (Array.isArray(value)) return new Set(value.filter((id) => typeof id === 'string'));
  } catch {
    // A disabled or damaged local store must not block the feed.
  }
  return new Set();
}

function legacyToFeedItem(legacy: GoalUpdate): GoalUpdateV2FeedItem {
  const trimmed = legacy.content.trim();
  const preview = trimmed && trimmed !== legacy.title.trim() ? trimmed.slice(0, 180) : '';
  return {
    updateId: legacy.updateId,
    seq: 0,
    goalId: legacy.goalId,
    goalTitle: legacy.goalTitle,
    kind: 'update',
    emoji: '📌',
    title: legacy.title,
    preview,
    hasDetail: Boolean(preview || legacy.evidenceRefs.length || legacy.card),
    publishedAt: legacy.publishedAt,
    extraAttachmentCount: 0,
  };
}

function legacyToDetail(legacy: GoalUpdate): GoalUpdateV2Detail {
  const trimmed = legacy.content.trim();
  return {
    updateId: legacy.updateId,
    seq: 0,
    goalId: legacy.goalId,
    goalTitle: legacy.goalTitle,
    kind: 'update',
    emoji: '📌',
    title: legacy.title,
    content: trimmed === legacy.title.trim() ? '' : legacy.content,
    publishedAt: legacy.publishedAt,
    attachments: [],
    inlineImages: [],
    evidenceRefs: [...legacy.evidenceRefs],
    ...(legacy.card ? { card: legacy.card } : {}),
  };
}

export function isNotFoundError(error: unknown): boolean {
  if (
    error &&
    typeof error === 'object' &&
    'status' in error &&
    (error as { status?: unknown }).status === 404
  ) {
    return true;
  }
  const msg = error instanceof Error ? error.message : String(error);
  return msg === 'not_found' || msg === 'gateway_http_404';
}

export function isForbiddenError(error: unknown): boolean {
  if (
    error &&
    typeof error === 'object' &&
    'status' in error &&
    (error as { status?: unknown }).status === 403
  ) {
    return true;
  }
  const msg = error instanceof Error ? error.message : String(error);
  return msg === 'forbidden' || msg === 'gateway_http_403';
}

function isTimeoutError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return error.name === 'TimeoutError' || /timeout|timed\s*out/i.test(error.message);
}

export interface ProgressFeedDelta {
  seq: number;
  items: readonly GoalUpdateV2FeedItem[];
}

function useProgressFeed(key: string, goalId: string | undefined) {
  const filter = goalId ? { goalId } : {};
  const generation = useRef(0);
  const [items, setItems] = useState<GoalUpdateV2FeedItem[]>([]);
  const [latestDelta, setLatestDelta] = useState<ProgressFeedDelta>();
  const [cursor, setCursor] = useState<string>();
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [refreshError, setRefreshError] = useState('');
  const [moreError, setMoreError] = useState('');
  const mounted = useRef(false);
  const morePending = useRef(false);
  const initializedRef = useRef(false);
  const latestSeqRef = useRef(0);
  const itemsRef = useRef<GoalUpdateV2FeedItem[]>([]);
  const cursorRef = useRef<string | undefined>(undefined);
  const hasLoadedOlderRef = useRef(false);
  const boundTzRef = useRef<string>(localTimezone());
  const legacyModeRef = useRef(false);
  const legacyMapRef = useRef<Map<string, GoalUpdate>>(new Map());

  useLayoutEffect(() => {
    if (goalId === undefined) return;
    mounted.current = true;
    generation.current++;
    morePending.current = false;
    setLoadingMore(false);
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    initializedRef.current = false;
    latestSeqRef.current = 0;
    itemsRef.current = [];
    cursorRef.current = undefined;
    hasLoadedOlderRef.current = false;
    boundTzRef.current = localTimezone();
    legacyModeRef.current = false;
    legacyMapRef.current.clear();
    setItems([]);
    setLatestDelta(undefined);
    setCursor(undefined);
    setLoading(true);
    setRefreshError('');
    setMoreError('');

    async function refreshLegacy() {
      const page = await client.goalUpdates();
      if (stopped) return;
      for (const row of page.items) legacyMapRef.current.set(row.updateId, row);
      const mapped = page.items.map(legacyToFeedItem);
      const prevIds = new Set(itemsRef.current.map((row) => row.updateId));
      const newlyArrived = initializedRef.current
        ? mapped.filter((row) => !prevIds.has(row.updateId))
        : [];
      const merged = mergeUpdates(itemsRef.current, mapped);
      itemsRef.current = merged;
      setItems(merged);
      if (newlyArrived.length > 0) {
        setLatestDelta((prev) => ({ seq: (prev?.seq ?? 0) + 1, items: newlyArrived }));
      }
      if (!initializedRef.current) {
        initializedRef.current = true;
        cursorRef.current = page.nextCursor;
        setCursor(page.nextCursor);
      }
      setRefreshError('');
    }

    let refreshInFlight = false;
    let needsCatchUp = false;

    function scheduleNext() {
      clearTimeout(timer);
      if (stopped) return;
      if (typeof document !== 'undefined' && document.hidden) return;
      timer = setTimeout(() => void refresh(), 4000);
    }

    async function refresh() {
      if (stopped) return;
      if (typeof document !== 'undefined' && document.hidden) {
        needsCatchUp = true;
        return;
      }
      if (refreshInFlight) {
        needsCatchUp = true;
        return;
      }
      refreshInFlight = true;
      needsCatchUp = false;
      const deliveredInCycle: GoalUpdateV2FeedItem[] = [];
      const timezone = boundTzRef.current;
      try {
        if (legacyModeRef.current) {
          await refreshLegacy();
        } else if (!initializedRef.current) {
          try {
            const page = await client.goalUpdatesFeedV2({
              ...filter,
              timezone,
              days: 2,
              limit: 30,
            });
            if (!stopped) {
              initializedRef.current = true;
              latestSeqRef.current = Math.max(latestSeqRef.current, page.latestSeq);
              const merged = mergeUpdates(itemsRef.current, page.items);
              itemsRef.current = merged;
              cursorRef.current = page.nextCursor;
              setItems(merged);
              setCursor(page.nextCursor);
              setRefreshError('');
            }
          } catch (err) {
            if (stopped) return;
            if (!goalId && isNotFoundError(err)) {
              legacyModeRef.current = true;
              await refreshLegacy();
            } else {
              throw err;
            }
          }
        } else {
          // Commit each contiguous delta batch atomically with its local cursor so a mid-burst 503
          // never advances latestSeqRef past unmerged items; next poll resumes seamlessly.
          let batches = 0;
          let batchAfterSeq = latestSeqRef.current;
          let keepGoing = true;

          while (keepGoing && batches < 10 && !stopped) {
            batches++;
            const delta = await client.goalUpdatesFeedV2({
              ...filter,
              timezone,
              afterSeq: batchAfterSeq,
              limit: 30,
            });
            if (stopped) break;
            if (delta.items.length > 0) {
              const merged = mergeIncrementalUpdates(itemsRef.current, delta.items, {
                ...(cursorRef.current ? { currentCursor: cursorRef.current } : {}),
                hasLoadedOlder: hasLoadedOlderRef.current,
                timezone,
              });
              if (merged.needsCursor) {
                // A backfill created history below a previously complete first page.
                // Fetch its opaque cursor without advancing the incremental watermark.
                const anchor = await client.goalUpdatesFeedV2({
                  ...filter,
                  timezone,
                  days: 2,
                  limit: 30,
                });
                if (stopped) break;
                if (anchor.nextCursor) merged.nextCursor = anchor.nextCursor;
                else merged.items = mergeUpdates(merged.items, anchor.items);
              }
              deliveredInCycle.push(...delta.items);
              itemsRef.current = merged.items;
              setItems(merged.items);
              if (merged.nextCursor !== cursorRef.current) {
                cursorRef.current = merged.nextCursor;
                setCursor(merged.nextCursor);
              }
            }
            const nextSeq = Math.max(batchAfterSeq, delta.latestSeq);
            if (nextSeq > latestSeqRef.current) {
              latestSeqRef.current = nextSeq;
            }
            keepGoing = Boolean(
              delta.hasMoreNewer && delta.items.length > 0 && nextSeq > batchAfterSeq,
            );
            batchAfterSeq = nextSeq;
          }
          if (!stopped) {
            setRefreshError('');
          }
        }
      } catch {
        if (!stopped) setRefreshError(t('desktop.goal.reconnecting'));
      } finally {
        // Deliver committed batches even if the next request failed.
        if (!stopped && deliveredInCycle.length > 0) {
          setLatestDelta({ seq: latestSeqRef.current, items: deliveredInCycle });
        }
        refreshInFlight = false;
        if (!stopped) {
          setLoading(false);
          if (needsCatchUp && (typeof document === 'undefined' || !document.hidden)) {
            void refresh();
          } else {
            scheduleNext();
          }
        }
      }
    }

    const onVisibilityChange = () => {
      if (stopped) return;
      if (document.hidden) {
        clearTimeout(timer);
      } else {
        clearTimeout(timer);
        void refresh();
      }
    };
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibilityChange);
    }

    void refresh();
    return () => {
      mounted.current = false;
      stopped = true;
      clearTimeout(timer);
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibilityChange);
      }
    };
  }, [key, goalId]);

  const more = useCallback(async () => {
    const current = generation.current;
    if (morePending.current || !cursor) return;
    morePending.current = true;
    setLoadingMore(true);
    setMoreError('');
    try {
      if (legacyModeRef.current) {
        const page = await client.goalUpdates(cursor);
        if (mounted.current && current === generation.current) {
          hasLoadedOlderRef.current = true;
          for (const row of page.items) legacyMapRef.current.set(row.updateId, row);
          const merged = mergeUpdates(itemsRef.current, page.items.map(legacyToFeedItem));
          itemsRef.current = merged;
          cursorRef.current = page.nextCursor;
          setItems(merged);
          setCursor(page.nextCursor);
          setMoreError('');
        }
      } else {
        // Older-page pagination MUST NEVER advance `latestSeqRef.current`!
        const page = await client.goalUpdatesFeedV2({
          ...filter,
          cursor,
          timezone: boundTzRef.current,
          days: 2,
          limit: 30,
        });
        if (mounted.current && current === generation.current) {
          hasLoadedOlderRef.current = true;
          const merged = mergeUpdates(itemsRef.current, page.items);
          itemsRef.current = merged;
          cursorRef.current = page.nextCursor;
          setItems(merged);
          setCursor(page.nextCursor);
          setMoreError('');
        }
      }
    } catch {
      if (mounted.current && current === generation.current)
        setMoreError(t('desktop.goal.olderUpdatesFailed'));
    } finally {
      if (current === generation.current) morePending.current = false;
      if (mounted.current && current === generation.current) setLoadingMore(false);
    }
  }, [cursor, goalId]);

  const getLegacyDetail = useCallback((updateId: string): GoalUpdateV2Detail | undefined => {
    const found = legacyMapRef.current.get(updateId);
    return found ? legacyToDetail(found) : undefined;
  }, []);

  return {
    items,
    latestDelta,
    cursor,
    loading,
    loadingMore,
    error: refreshError,
    moreError,
    more,
    isLegacyMode: legacyModeRef.current,
    getLegacyDetail,
  };
}

export function useGoalUpdates(scope: DataScope, isOpen: boolean) {
  const key = 'hh:goal-updates-read:v1:' + dataScopeKey(scope);
  const [filter, setFilter] = useState<{ key: string; goalId: string }>();
  const goalId = isOpen && filter?.key === key ? filter.goalId : '';
  useEffect(() => {
    if (!isOpen || filter?.key !== key) setFilter(undefined);
  }, [isOpen, filter, key]);
  // The global stream owns unread state and detail deltas. A filter has its own
  // cursor and is subscribed only while that filter is displayed.
  const all = useProgressFeed(key, '');
  const filtered = useProgressFeed(key, goalId || undefined);
  const [readIds, setReadIds] = useState(() => readUpdateIds(key));
  useEffect(() => {
    const syncReadIds = (event: StorageEvent) => {
      if (event.key === key) setReadIds(readUpdateIds(key));
    };
    setReadIds(readUpdateIds(key));
    window.addEventListener('storage', syncReadIds);
    return () => window.removeEventListener('storage', syncReadIds);
  }, [key]);

  const hasUnread = all.items.some((item) => !readIds.has(item.updateId));
  const readProgress = useVisibleReceipts(key, isOpen, {
    kind: 'progress',
    onVisible(ids) {
      if (ids.every((id) => readIds.has(id))) return;
      const next = new Set([...readUpdateIds(key), ...readIds, ...ids]);
      setReadIds(next);
      try {
        localStorage.setItem(key, JSON.stringify([...next]));
      } catch {
        // Reading still clears the badge in this window when storage is unavailable.
      }
    },
  });

  return {
    ...(goalId ? filtered : all),
    goalId,
    filterByGoal: (id: string) => setFilter(id ? { key, goalId: id } : undefined),
    latestDelta: all.latestDelta,
    isLegacyMode: all.isLegacyMode,
    readProgress,
    hasUnread: !isOpen && hasUnread,
  };
}

function UpdateSource({
  title,
  task,
  onVisit,
  reader,
}: {
  title: string;
  task?: boolean;
  onVisit?: (() => void) | undefined;
  reader?: boolean;
}) {
  const contents = (
    <>
      {task ? <Icon name="checklist" /> : <Icon name="goals" />}
      <span>{title}</span>
    </>
  );
  return onVisit ? (
    <button type="button" className="update-goal-chip" data-ui-tooltip={title} onClick={onVisit}>
      {contents}
      {reader && <Icon name="chevron" />}
    </button>
  ) : (
    <span className="update-goal-chip" title={title}>
      {contents}
    </span>
  );
}

function WorkspaceSource({
  item,
  current,
  open,
}: {
  item: Pick<GoalUpdateV2FeedItem, 'goalId' | 'taskId' | 'taskTitle'>;
  current: boolean;
  open: ((goalId: string, taskId: string, title: string) => void) | undefined;
}) {
  const { goalId, taskId, taskTitle } = item;
  if (!taskId && !taskTitle)
    return (
      <span className="workspace-source overall">
        <svg
          viewBox="0 0 20 20"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.6"
          aria-hidden="true"
        >
          {[8, 4, 1].map((radius) => (
            <circle key={radius} cx="10" cy="10" r={radius} />
          ))}
        </svg>
        <span>{t('desktop.goal.overall')}</span>
      </span>
    );
  const label = taskTitle || t('desktop.goal.missingTask');
  const content = (
    <>
      <Icon name="checklist" />
      <span>{label}</span>
    </>
  );
  if (current || !taskId || !taskTitle || !open)
    return (
      <span className="workspace-source" aria-current={current || undefined} title={label}>
        {content}
      </span>
    );
  return (
    <button
      type="button"
      className="workspace-source"
      title={label}
      onClick={() => open(goalId, taskId, taskTitle)}
    >
      {content}
      <Icon name="chevron" />
    </button>
  );
}

export function ProgressUpdateCard({
  activeTaskId,
  item,
  timeId,
  registerRead,
  variant = 'feed',
  onOpenUpdate,
  onOpenGoal,
  onOpenTask,
  onOpenAttachment,
}: {
  item: GoalUpdateV2FeedItem;
  timeId: string;
  registerRead?: ReturnType<typeof useVisibleReceipts>;
  activeTaskId?: string;
  variant?: 'feed' | 'task' | 'workspace';
  onOpenUpdate(item: GoalUpdateV2FeedItem): void;
  onOpenGoal?: ((goalId: string) => void) | undefined;
  onOpenTask?: ((goalId: string, taskId: string, title: string) => void) | undefined;
  onOpenAttachment(item: GoalUpdateV2FeedItem, ref: string): void;
}) {
  // Native and web previews fetch bytes through the authenticated client before an img exists.
  const card = useRef<HTMLElement>(null);
  useEffect(() => registerRead?.(card.current), [registerRead, item.updateId]);
  const [nearby, setNearby] = useState(false);
  const hasCover = Boolean(item.cover);
  useEffect(() => {
    if (!hasCover || !card.current) return;
    const observer = new IntersectionObserver(
      ([entry]) => setNearby(Boolean(entry?.isIntersecting)),
      { rootMargin: '320px' },
    );
    observer.observe(card.current);
    return () => observer.disconnect();
  }, [hasCover]);
  const coverState = useCardCover(item.updateId, hasCover && nearby);
  const hasBody = item.preview.trim().length > 0;
  const isTask = variant === 'task';
  const totalAttachments = item.firstAttachment ? 1 + item.extraAttachmentCount : 0;
  const hasActionRow = Boolean((!isTask && onOpenGoal) || item.firstAttachment);

  const sourceActions = hasActionRow ? (
    <div
      className={`update-card-actions is-refs-bar${isTask ? ' task-timeline-card-actions' : ''}`}
    >
      {!isTask && onOpenGoal && (
        <UpdateSource title={item.goalTitle} onVisit={() => onOpenGoal(item.goalId)} />
      )}
      {variant === 'feed' && onOpenTask && item.taskTitle && item.taskId && (
        <UpdateSource
          task
          title={item.taskTitle}
          onVisit={() => onOpenTask(item.goalId, item.taskId!, item.taskTitle!)}
        />
      )}
      {item.firstAttachment && (
        <div className="update-attachment-group">
          <button
            type="button"
            className="update-attachment-chip"
            aria-haspopup="dialog"
            aria-label={t('desktop.goal.previewAttachment', { name: item.firstAttachment.name })}
            data-ui-tooltip={item.firstAttachment.name}
            onClick={() => onOpenAttachment(item, item.firstAttachment!.ref)}
          >
            <Icon name="paperclip" />
            <AttachmentFileName filename={item.firstAttachment.name} />
          </button>
          {item.extraAttachmentCount > 0 && (
            <button
              type="button"
              className="update-attachment-more"
              aria-haspopup="dialog"
              aria-label={t('desktop.goal.viewAllAttachments', {
                count: String(totalAttachments),
              })}
              onClick={() => onOpenAttachment(item, item.firstAttachment!.ref)}
            >
              +{item.extraAttachmentCount}
            </button>
          )}
        </div>
      )}
    </div>
  ) : null;

  const alt = item.cover?.alt || item.title;
  return (
    <article ref={card} className="progress-row" data-update-id={item.updateId}>
      <div className="progress-when">
        <time id={timeId + '-' + item.updateId} dateTime={item.publishedAt}>
          {isTask && formatDayDividerLabel(new Date(item.publishedAt)) + ' '}
          {formatUpdateClock(item.publishedAt)}
        </time>
        {(variant === 'feed' || item.kind !== 'update') && <ProgressKindLabel kind={item.kind} />}
      </div>
      {variant === 'workspace' && (
        <WorkspaceSource
          item={item}
          current={!!activeTaskId && item.taskId === activeTaskId}
          open={onOpenTask}
        />
      )}
      <div className="progress-content">
        <button
          type="button"
          className="progress-open"
          aria-haspopup="dialog"
          aria-describedby={timeId + '-' + item.updateId}
          aria-label={t('desktop.goal.viewNamed', { title: item.title })}
          onClick={(event) => {
            const selection = window.getSelection();
            if (
              event.detail &&
              selection &&
              !selection.isCollapsed &&
              selection.containsNode(event.currentTarget, true)
            )
              return;
            onOpenUpdate(item);
          }}
        >
          <strong>{item.title}</strong>
          {(hasBody || item.hasDetail) && (
            <span>
              {item.preview}
              {item.hasDetail && !isTask && (
                <span className="progress-read">{t('desktop.goal.readUpdate')}</span>
              )}
            </span>
          )}
          {item.cover && coverState.src && (
            <span className="progress-cover">
              <img
                src={coverState.src}
                alt={alt}
                onError={() =>
                  invalidateCardCover('cover:' + (desktopIdentity() ?? '') + ':' + item.updateId)
                }
              />
            </span>
          )}
        </button>
        {sourceActions}
      </div>
    </article>
  );
}

export function useProgressOverlays({
  onGoal,
  onTask,
  isLegacyMode,
  getLegacyDetail,
}: {
  onGoal?: ((id: string) => boolean) | undefined;
  onTask?: (goalId: string, taskId: string, title: string) => void;
  isLegacyMode?: boolean | undefined;
  getLegacyDetail?: ((updateId: string) => GoalUpdateV2Detail | undefined) | undefined;
}) {
  useDesktopLanguage();
  const [selectedItem, setSelectedItem] = useState<GoalUpdateV2FeedItem>();
  const [detailOpenSession, setDetailOpenSession] = useState(0);
  const [detail, setDetail] = useState<GoalUpdateV2Detail>();
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState('');

  const [attachmentDialog, setAttachmentDialog] = useState<{
    progressId: string;
    attachments: readonly GoalUpdateV2Attachment[];
    activeRef: string;
  }>();
  const [attachmentPreview, setAttachmentPreview] = useState<ArtifactPreview>();
  const [attachmentError, setAttachmentError] = useState('');
  const [attachmentReloadTick, setAttachmentReloadTick] = useState(0);
  const [attachmentMaximized, setAttachmentMaximized] = useState(false);
  const [goalError, setGoalError] = useState(false);

  const attachmentBodyRef = useRef<HTMLDivElement>(null);
  const detailReturnFocusRef = useRef<HTMLElement | null>(null);
  const attachmentReturnFocusRef = useRef<HTMLElement | null>(null);
  const previewSeqRef = useRef(0);

  // Fetch full detail on demand on every detail open (re-verifies live media & attachments).
  useEffect(() => {
    if (!selectedItem) {
      setDetail(undefined);
      setDetailLoading(false);
      setDetailError('');
      return;
    }
    if (isLegacyMode) {
      const fallback = getLegacyDetail?.(selectedItem.updateId);
      setDetail(fallback);
      setDetailLoading(false);
      setDetailError(fallback ? '' : t('desktop.goal.detailFailed'));
      return;
    }
    let active = true;
    setDetail(undefined);
    setDetailLoading(true);
    setDetailError('');
    void client.goalUpdateDetailV2(selectedItem.updateId).then(
      (value) => {
        if (!active) return;
        setDetail(value);
        setDetailLoading(false);
      },
      () => {
        if (!active) return;
        setDetailError(t('desktop.goal.detailFailed'));
        setDetailLoading(false);
      },
    );
    return () => {
      active = false;
    };
  }, [selectedItem, detailOpenSession, isLegacyMode, getLegacyDetail]);

  // Fetch active attachment preview with genuine AbortController cancellation on tab switch.
  useEffect(() => {
    if (!attachmentDialog) return;
    if (attachmentBodyRef.current) attachmentBodyRef.current.scrollTop = 0;
    const controller = new AbortController();
    const seq = ++previewSeqRef.current;
    setAttachmentPreview(undefined);
    setAttachmentError('');
    void client
      .goalUpdateAttachmentPreview(attachmentDialog.progressId, attachmentDialog.activeRef, {
        signal: controller.signal,
      })
      .then(
        (value) => {
          if (!controller.signal.aborted && previewSeqRef.current === seq) {
            setAttachmentPreview(value);
          }
        },
        (error) => {
          if (!controller.signal.aborted && previewSeqRef.current === seq) {
            setAttachmentError(
              isTimeoutError(error)
                ? t('desktop.artifacts.timeout')
                : t('desktop.artifacts.readFailed'),
            );
          }
        },
      );
    return () => {
      controller.abort();
    };
  }, [attachmentDialog?.progressId, attachmentDialog?.activeRef, attachmentReloadTick]);

  const activeAttachment = attachmentDialog?.attachments.find(
    (item) => item.ref === attachmentDialog.activeRef,
  );

  // Disambiguate duplicate attachment filenames cleanly (e.g. report.csv #1 / #2) without showing internal IDs.
  const duplicateNames = new Set<string>();
  if (attachmentDialog) {
    const seen = new Set<string>();
    for (const att of attachmentDialog.attachments) {
      if (seen.has(att.name)) duplicateNames.add(att.name);
      seen.add(att.name);
    }
  }

  const openAttachmentFromCard = useCallback((item: GoalUpdateV2FeedItem, ref: string) => {
    if (!item.firstAttachment) return;
    attachmentReturnFocusRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setAttachmentDialog({
      progressId: item.updateId,
      attachments: [item.firstAttachment],
      activeRef: ref,
    });
    if (item.extraAttachmentCount > 0) {
      void client.goalUpdateDetailV2(item.updateId).then(
        (full) => {
          setAttachmentDialog((current) =>
            current && current.progressId === item.updateId && full.attachments.length > 0
              ? { ...current, attachments: full.attachments }
              : current,
          );
        },
        () => {
          // Keep the first attachment preview open even if extra metadata fetch fails.
        },
      );
    }
  }, []);

  const openAttachmentFromDetail = useCallback(
    (progressId: string, attachments: readonly GoalUpdateV2Attachment[], ref: string) => {
      if (!attachments.length) return;
      attachmentReturnFocusRef.current =
        document.activeElement instanceof HTMLElement ? document.activeElement : null;
      setAttachmentDialog({ progressId, attachments, activeRef: ref });
    },
    [],
  );

  const closeAttachmentPreview = useCallback(() => {
    previewSeqRef.current++;
    setAttachmentDialog(undefined);
    setAttachmentMaximized(false);
    const target = attachmentReturnFocusRef.current;
    attachmentReturnFocusRef.current = null;
    if (target?.isConnected) {
      requestAnimationFrame(() => target.focus({ preventScroll: true }));
    }
  }, []);

  const openUpdate = useCallback((item: GoalUpdateV2FeedItem) => {
    detailReturnFocusRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setGoalError(false);
    setDetailOpenSession((s) => s + 1);
    setSelectedItem(item);
  }, []);

  const closeUpdate = useCallback(() => {
    setSelectedItem(undefined);
    setGoalError(false);
    const target = detailReturnFocusRef.current;
    detailReturnFocusRef.current = null;
    if (target?.isConnected) {
      requestAnimationFrame(() => target.focus({ preventScroll: true }));
    }
  }, []);

  const openGoal = useCallback(
    (id: string) => {
      if (!onGoal) return;
      setGoalError(!onGoal(id));
    },
    [onGoal],
  );

  const renderProgressImage = useCallback(
    (src: string, alt: string) => {
      if (!detail) return <>{alt}</>;
      return (
        <ProgressInlineImage
          detailId={detail.updateId}
          inlineImages={detail.inlineImages}
          openSession={detailOpenSession}
          src={src}
          alt={alt}
        />
      );
    },
    [detail, detailOpenSession],
  );

  const title = detail?.title ?? selectedItem?.title;
  const taskTitle = detail?.taskTitle ?? selectedItem?.taskTitle;
  const taskId = detail?.taskId ?? selectedItem?.taskId;
  const overlays = (
    <>
      <OverlayPresence>
        {selectedItem && (
          <Drawer
            title={t('settings.App.progressDetails')}
            placement="center"
            className="prd-dialog update-detail-dialog"
            onClose={closeUpdate}
          >
            <article className="update-detail-body" tabIndex={0} aria-label={title}>
              <h2>{title}</h2>
              <div className="update-detail-meta">
                {!onGoal && (
                  <WorkspaceSource
                    item={{ ...selectedItem, ...detail }}
                    current={false}
                    open={undefined}
                  />
                )}
                <ProgressKindLabel kind={selectedItem.kind} />
                <time dateTime={selectedItem.publishedAt}>
                  {formatUpdateTime(selectedItem.publishedAt)}
                </time>
              </div>
              {detail?.cover && (
                <DetailCoverImage
                  updateId={detail.updateId}
                  alt={detail.cover.alt ?? detail.title}
                  openSession={detailOpenSession}
                />
              )}
              {detailLoading ? (
                <p role="status">
                  <LoadingLabel>{t('desktop.goal.detailLoading')}</LoadingLabel>
                </p>
              ) : detailError ? (
                <div className="update-attachment-error" role="alert">
                  <p className="update-attachment-error-text">{detailError}</p>
                  <button
                    type="button"
                    className="update-load-more-btn"
                    onClick={() => setDetailOpenSession((s) => s + 1)}
                  >
                    {t('desktop.task.timelineRetry')}
                  </button>
                </div>
              ) : detail ? (
                <>
                  {detail.content.trim() && detail.content.trim() !== title?.trim() && (
                    <MessageMarkdown text={detail.content} renderImage={renderProgressImage} />
                  )}
                  {detail.card && (
                    <div className="update-result">
                      <UpdateMetrics card={detail.card} />
                    </div>
                  )}
                  {detail.attachments.length > 0 && (
                    <section
                      className="update-detail-attachments"
                      aria-label={t('desktop.goal.attachmentsLabel')}
                    >
                      <p className="update-detail-attachments-label">
                        {detail.attachments.length === 1
                          ? t('desktop.goal.attachmentsHeadingOne')
                          : t('desktop.goal.attachmentsHeading', {
                              count: String(detail.attachments.length),
                            })}
                      </p>
                      <div className="update-detail-attachments-list">
                        {detail.attachments.map((att, idx) => {
                          const sizeLabel = formatByteSize(att.sizeBytes);
                          const dupCount = detail.attachments.filter(
                            (a) => a.name === att.name,
                          ).length;
                          const label = dupCount > 1 ? `${att.name} (#${idx + 1})` : att.name;
                          return (
                            <button
                              type="button"
                              key={att.ref}
                              className="update-detail-attachment-row"
                              aria-haspopup="dialog"
                              onClick={() =>
                                openAttachmentFromDetail(
                                  detail.updateId,
                                  detail.attachments,
                                  att.ref,
                                )
                              }
                            >
                              <Icon name="paperclip" />
                              <span className="update-detail-attachment-file">{label}</span>
                              {sizeLabel && (
                                <span className="update-detail-attachment-size">{sizeLabel}</span>
                              )}
                            </button>
                          );
                        })}
                      </div>
                    </section>
                  )}
                  <EvidenceLinks refs={detail.evidenceRefs} />
                </>
              ) : null}
              {goalError && (
                <FeedbackToast tone="danger">{t('desktop.goal.openFailed')}</FeedbackToast>
              )}
              <footer className="update-card-actions is-refs-bar">
                <UpdateSource
                  reader
                  title={detail?.goalTitle ?? selectedItem.goalTitle}
                  onVisit={onGoal && (() => openGoal(selectedItem.goalId))}
                />
                {taskTitle && (
                  <UpdateSource
                    reader
                    task
                    title={taskTitle}
                    onVisit={
                      onTask && taskId
                        ? () => onTask(selectedItem.goalId, taskId, taskTitle)
                        : undefined
                    }
                  />
                )}
              </footer>
            </article>
          </Drawer>
        )}
      </OverlayPresence>

      <OverlayPresence>
        {attachmentDialog &&
          activeAttachment &&
          (() => {
            const previewKind = attachmentPreview?.kind;
            const isDocumentPreview =
              previewKind === 'html' || previewKind === 'markdown' || previewKind === 'text';
            const isImagePreview = previewKind === 'image';
            const activeSizeLabel = formatByteSize(activeAttachment.sizeBytes);
            const resizeLabel = attachmentMaximized
              ? t('desktop.artifacts.restore')
              : t('desktop.artifacts.maximize');
            const dialogClasses = [
              'prd-dialog',
              'update-attachment-dialog',
              isDocumentPreview ? 'is-document-preview' : '',
              isImagePreview ? 'is-image-preview' : '',
              attachmentMaximized ? 'is-maximized' : '',
            ]
              .filter(Boolean)
              .join(' ');
            const bodyClasses = [
              'update-attachment-preview-body',
              previewKind === 'html' ? 'is-html-frame' : '',
              previewKind === 'image' ? 'is-image-frame' : '',
            ]
              .filter(Boolean)
              .join(' ');
            const previewBody = (
              <div ref={attachmentBodyRef} className={bodyClasses}>
                {attachmentError ? (
                  <div className="update-attachment-error" role="alert">
                    <p className="update-attachment-error-text">{attachmentError}</p>
                    <button
                      type="button"
                      className="update-load-more-btn"
                      onClick={() => setAttachmentReloadTick((n) => n + 1)}
                    >
                      {t('desktop.task.timelineRetry')}
                    </button>
                  </div>
                ) : attachmentPreview ? (
                  <ArtifactPreviewContent
                    preview={attachmentPreview}
                    title={activeAttachment.name}
                  />
                ) : (
                  <p role="status">
                    <LoadingLabel>{t('desktop.artifacts.loading')}</LoadingLabel>
                  </p>
                )}
              </div>
            );
            return (
              <Drawer
                title={
                  attachmentDialog.attachments.length > 1
                    ? t('desktop.goal.attachmentsHeading', {
                        count: String(attachmentDialog.attachments.length),
                      })
                    : activeAttachment.name
                }
                className={dialogClasses}
                actions={
                  <>
                    {activeSizeLabel && (
                      <span className="update-attachment-head-size">{activeSizeLabel}</span>
                    )}
                    <button
                      type="button"
                      className="icon-button update-attachment-resize-btn"
                      aria-label={resizeLabel}
                      aria-pressed={attachmentMaximized}
                      data-ui-tooltip={resizeLabel}
                      onClick={() => setAttachmentMaximized((value) => !value)}
                    >
                      {attachmentMaximized ? (
                        <svg
                          viewBox="0 0 16 16"
                          width="15"
                          height="15"
                          fill="none"
                          stroke="currentColor"
                          strokeWidth="1.5"
                          strokeLinecap="round"
                          strokeLinejoin="round"
                          aria-hidden="true"
                        >
                          <path d="M6 2.5V6H2.5" />
                          <path d="M2.5 2.5L6 6" />
                          <path d="M10 13.5V10h3.5" />
                          <path d="M13.5 13.5L10 10" />
                        </svg>
                      ) : (
                        <svg
                          viewBox="0 0 16 16"
                          width="15"
                          height="15"
                          fill="none"
                          stroke="currentColor"
                          strokeWidth="1.5"
                          strokeLinecap="round"
                          strokeLinejoin="round"
                          aria-hidden="true"
                        >
                          <path d="M9.5 2.5h4v4" />
                          <path d="M13.5 2.5L9 7" />
                          <path d="M6.5 13.5h-4v-4" />
                          <path d="M2.5 13.5L7 9" />
                        </svg>
                      )}
                    </button>
                  </>
                }
                onClose={closeAttachmentPreview}
              >
                {attachmentDialog.attachments.length > 1 ? (
                  <Tabs
                    className="update-attachment-switcher"
                    variant="secondary"
                    selectedKey={attachmentDialog.activeRef}
                    onSelectionChange={(key) =>
                      setAttachmentDialog((current) =>
                        current ? { ...current, activeRef: String(key) } : current,
                      )
                    }
                  >
                    <Tabs.ListContainer>
                      <Tabs.List
                        className="update-attachment-tabs"
                        aria-label={t('desktop.goal.allAttachments')}
                      >
                        {attachmentDialog.attachments.map((att, idx) => {
                          const suffix = duplicateNames.has(att.name) ? ` #${idx + 1}` : undefined;
                          const fullLabel = suffix ? att.name + suffix : att.name;
                          return (
                            <Tabs.Tab
                              id={att.ref}
                              key={att.ref}
                              className="update-attachment-tab"
                              aria-label={fullLabel}
                              data-ui-tooltip={fullLabel}
                            >
                              <Icon name="paperclip" />
                              <AttachmentFileName
                                filename={att.name}
                                {...(suffix ? { suffix } : {})}
                              />
                            </Tabs.Tab>
                          );
                        })}
                      </Tabs.List>
                    </Tabs.ListContainer>
                    <Tabs.Panel
                      key={attachmentDialog.activeRef}
                      className="update-attachment-panel"
                      id={attachmentDialog.activeRef}
                    >
                      {previewBody}
                    </Tabs.Panel>
                  </Tabs>
                ) : (
                  previewBody
                )}
              </Drawer>
            );
          })()}
      </OverlayPresence>
    </>
  );

  return {
    openUpdate,
    openAttachmentFromCard,
    openGoal,
    goalError: goalError && !selectedItem,
    hasOpenOverlay: Boolean(selectedItem || attachmentDialog),
    overlays,
  };
}

export function GoalUpdatesPanel({
  feed,
  filtered,
  onTask,
  onGoal,
  onIdeas,
}: {
  feed: ReturnType<typeof useGoalUpdates>;
  filtered: boolean;
  onTask(goalId: string, taskId: string, title: string): void;
  onGoal(id: string): boolean;
  onIdeas(): void;
}) {
  useDesktopLanguage();
  const { items, cursor, loading, loadingMore, error, moreError, more } = feed;
  function openTask(goalId: string, taskId: string, title: string) {
    if (onGoal(goalId)) onTask(goalId, taskId, title);
  }
  const [hasLoadedOlder, setHasLoadedOlder] = useState(false);
  const feedRef = useRef<HTMLDivElement>(null);
  const prevScrollTopRef = useRef(0);
  const lastRequestedCursorRef = useRef<string | undefined>(undefined);
  const prevTopAnchorRef = useRef<{
    firstId?: string | undefined;
    scrollHeight: number;
    scrollTop: number;
  }>({
    scrollHeight: 0,
    scrollTop: 0,
  });
  const updateTimeId = useId();
  const { openUpdate, openAttachmentFromCard, openGoal, goalError, overlays } = useProgressOverlays(
    {
      onGoal,
      onTask: openTask,
      isLegacyMode: feed.isLegacyMode,
      getLegacyDetail: feed.getLegacyDetail,
    },
  );

  // Preserve reading position when polling prepends new items at the top while user is scrolled down.
  useLayoutEffect(() => {
    const scroller = findScrollParent(feedRef.current);
    const readMetrics = () =>
      scroller === window
        ? { scrollTop: window.scrollY, scrollHeight: document.documentElement.scrollHeight }
        : {
            scrollTop: (scroller as HTMLElement).scrollTop,
            scrollHeight: (scroller as HTMLElement).scrollHeight,
          };
    const nextFirstId = items[0]?.updateId;
    const prev = prevTopAnchorRef.current;
    const now = readMetrics();
    if (
      prev.firstId &&
      nextFirstId &&
      prev.firstId !== nextFirstId &&
      prev.scrollTop > 40 &&
      now.scrollHeight > prev.scrollHeight
    ) {
      const delta = now.scrollHeight - prev.scrollHeight;
      if (scroller === window) {
        window.scrollTo({ top: prev.scrollTop + delta, behavior: 'instant' as ScrollBehavior });
      } else {
        (scroller as HTMLElement).scrollTop = prev.scrollTop + delta;
      }
    }
    const updated = readMetrics();
    prevTopAnchorRef.current = {
      firstId: nextFirstId,
      scrollHeight: updated.scrollHeight,
      scrollTop: updated.scrollTop,
    };
  }, [items]);

  // Track scroll position continuously so top-prepend anchor preservation works even when all history is loaded.
  useEffect(() => {
    const scroller = findScrollParent(feedRef.current);
    const readScroll = () => {
      if (scroller === window) {
        const doc = document.documentElement;
        return {
          scrollTop: window.scrollY,
          clientHeight: window.innerHeight,
          scrollHeight: doc.scrollHeight,
        };
      }
      const el = scroller as HTMLElement;
      return {
        scrollTop: el.scrollTop,
        clientHeight: el.clientHeight,
        scrollHeight: el.scrollHeight,
      };
    };
    prevScrollTopRef.current = readScroll().scrollTop;
    const onScroll = () => {
      const { scrollTop, clientHeight, scrollHeight } = readScroll();
      prevTopAnchorRef.current = {
        ...prevTopAnchorRef.current,
        scrollTop,
        scrollHeight,
      };
      const scrollingDown = scrollTop > prevScrollTopRef.current;
      prevScrollTopRef.current = scrollTop;
      if (!cursor || loading || loadingMore || moreError) return;
      if (!scrollingDown || scrollTop <= 40) return;
      if (scrollHeight <= clientHeight + 48) return;
      if (scrollHeight - (scrollTop + clientHeight) > 180) return;
      if (lastRequestedCursorRef.current === cursor) return;
      lastRequestedCursorRef.current = cursor;
      setHasLoadedOlder(true);
      void more();
    };
    scroller.addEventListener('scroll', onScroll, { passive: true });
    return () => scroller.removeEventListener('scroll', onScroll);
  }, [cursor, loading, loadingMore, moreError, more]);

  function loadMoreManually() {
    if (!cursor || loadingMore) return;
    lastRequestedCursorRef.current = undefined;
    setHasLoadedOlder(true);
    void more();
  }

  if (!loading && !items.length && !cursor && !error) {
    return (
      <UiEmptyState
        className="progress-empty"
        title={t(filtered ? 'desktop.goal.noMatchingUpdates' : 'desktop.goal.updatesEmpty')}
        media={<Icon name="progress-feed" />}
      >
        {!filtered && (
          <Button type="button" variant="secondary" className="ui-empty-action" onPress={onIdeas}>
            {t('desktop.goal.startWithIdeas')}
          </Button>
        )}
      </UiEmptyState>
    );
  }

  const dayGroups = groupUpdatesByLocalDay(items);

  return (
    <div ref={feedRef} className="updates-feed items-progress">
      {error && <FeedbackToast tone="danger">{error}</FeedbackToast>}
      {loading && (
        <p role="status">
          <LoadingLabel>{t('desktop.goal.updatesLoading')}</LoadingLabel>
        </p>
      )}
      {goalError && <FeedbackToast tone="danger">{t('desktop.goal.openFailed')}</FeedbackToast>}
      {items.length > 0 && (
        <div className="update-day-groups">
          {dayGroups.map((group) => (
            <section
              className="update-day-section"
              key={group.dayKey}
              data-day-key={group.dayKey}
              aria-label={group.label}
            >
              <div className="update-day-divider">
                <span>{group.label}</span>
              </div>
              <div className="progress-list">
                {group.items.map((item) => (
                  <ProgressUpdateCard
                    key={item.updateId}
                    registerRead={feed.readProgress}
                    item={item}
                    timeId={updateTimeId}
                    variant="feed"
                    onOpenUpdate={openUpdate}
                    onOpenGoal={openGoal}
                    onOpenTask={openTask}
                    onOpenAttachment={openAttachmentFromCard}
                  />
                ))}
              </div>
            </section>
          ))}
        </div>
      )}
      {cursor ? (
        <div className="update-feed-footer">
          {moreError && (
            <p className="update-feed-error" role="alert">
              {moreError}
            </p>
          )}
          <button
            type="button"
            className="update-load-more-btn"
            disabled={loadingMore}
            onClick={loadMoreManually}
          >
            {loadingMore ? (
              <LoadingLabel>{t('desktop.action.loading')}</LoadingLabel>
            ) : moreError ? (
              t('desktop.goal.retryOlder')
            ) : (
              t('desktop.goal.loadOlder')
            )}
          </button>
        </div>
      ) : hasLoadedOlder ? (
        <div className="update-feed-footer">
          <span className="update-feed-end">{t('desktop.goal.allUpdatesShown')}</span>
        </div>
      ) : null}

      {overlays}
    </div>
  );
}

export function formatUpdateClock(value: string) {
  return new Date(value).toLocaleTimeString(desktopLanguage(), {
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
}

function formatUpdateTime(value: string) {
  const date = new Date(value);
  const time = date.toLocaleTimeString(desktopLanguage(), { hour: '2-digit', minute: '2-digit' });
  return `${date.toDateString() === new Date().toDateString() ? t('desktop.goal.today') : date.toLocaleDateString(desktopLanguage(), { month: 'long', day: 'numeric' })} ${time}`;
}

function UpdateMetrics({ card }: { card: ProgressCard }) {
  return (
    <>
      <small>{card.title}</small>
      {card.metrics.map((metric, index) => (
        <div className="update-metric" key={index}>
          <div>
            <strong>{metric.label}</strong>
            <p>{metric.target}</p>
            <p>{metric.note}</p>
          </div>
          <b>{metric.value}</b>
        </div>
      ))}
    </>
  );
}
