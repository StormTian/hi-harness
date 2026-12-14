import { browserPageUrlLimit, browserRecapMinutes } from '@hi-harness/contracts/browser-activity';
import { activityUrl, rankedPages, blockedSite, addPageTime } from './index.ts';
import { store, session, bindingKey } from './shared.js';

const maxGap = 75000;
const pagePrefix = 'activity-page:';
const pageKey = (url) => pagePrefix + url;
const indexKey = (i) => 'activity-index:' + i;
const settingKeys = ['recap', 'binding', 'recapMinutes', 'blockedSites'];
let settings;
let enabled;
let current;
let lastSegment;
let publishing;
let chain = Promise.resolve();

export function activity(fn) {
  const next = chain.then(fn);
  chain = next.catch(() => {
    current = undefined;
    lastSegment = undefined;
  });
  return next;
}

export function activitySettingsChanged(changes) {
  if (!changes || settingKeys.some((key) => key in changes)) {
    settings = undefined;
    if (changes?.recap) enabled = !!changes.recap.newValue;
    else if (!changes || changes.binding) enabled = undefined;
  }
}
function preferences() {
  if (!settings) {
    const read = (async () => {
      if (!(enabled ?? (await store.get('recap')).recap)) return { recap: false };
      return { recap: true, ...(await store.get(['binding', 'recapMinutes', 'blockedSites'])) };
    })();
    settings = read;
    read.then(
      (v) => {
        if (settings === read) enabled = !!v.recap && !!v.binding;
      },
      () => {
        if (settings === read) settings = undefined;
      },
    );
  }
  return settings;
}
export function signal(inputTab) {
  if (enabled === false) return;
  void activity(() => observe(Date.now(), inputTab)).catch(() => {});
}
export function closedTab(tabId) {
  if (lastSegment === undefined || lastSegment?.page?.tabId === tabId) signal();
}

async function focused(blockedSites) {
  const win = await chrome.windows.getLastFocused({ windowTypes: ['normal'] });
  if (
    !win.focused ||
    win.state === 'minimized' ||
    win.incognito ||
    (await chrome.idle.queryState(60)) !== 'active'
  )
    return null;
  const [tab] = await chrome.tabs.query({ active: true, windowId: win.id });
  const url = activityUrl(tab?.url);
  if (
    !url ||
    tab.incognito ||
    blockedSite(new URL(url).hostname, blockedSites) ||
    !(await chrome.permissions.contains({ origins: [new URL(url).origin + '/*'] }))
  )
    return null;
  return { tabId: tab.id, url, title: (tab.title || new URL(url).hostname).slice(0, 512) };
}

// The small directory is append-only during a window. Sampling reads one URL directly;
// only reporting, previewing or clearing the window needs its directory.
async function directory(count) {
  if (!count) return {};
  return store.get(Array.from({ length: count }, (_, i) => indexKey(i)));
}
async function rows(entries, permitted) {
  const keys = Object.values(entries).filter(permitted).map(pageKey);
  if (!keys.length) return [];
  const found = await store.get(keys);
  return Object.entries(found).map(([key, row]) => ({ ...row, url: key.slice(pagePrefix.length) }));
}
async function clearRows(entries) {
  const keys = [...Object.keys(entries), ...Object.values(entries).map(pageKey)];
  if (keys.length) await store.remove(keys);
}
async function loadWindow(owner, permitted) {
  let { activityLog: log } = await store.get('activityLog');
  if (!log) return;
  let dirty = false;
  if (log.clearCount) {
    // The worker may have stopped after committing the new window but before retiring the old rows.
    await clearRows(await directory(log.clearCount));
    delete log.clearCount;
    dirty = true;
  }
  if (log.owner !== owner) {
    await clearRows(await directory(log.count));
    return;
  }
  // Older workers could retain a report that the host rejected before ingestion.
  if (log.pending?.pages.some((p) => p.url.length > browserPageUrlLimit)) {
    const pages = log.pending.pages.filter((p) => permitted(p.url));
    if (pages.length) log.pending.pages = pages;
    else delete log.pending;
    dirty = true;
  }
  if (!log.totals && !log.spans) {
    if (dirty) await store.set({ activityLog: log });
    return log;
  }
  const totals = log.totals ?? {};
  if (log.spans) {
    for (const span of log.spans)
      addPageTime(
        totals,
        span,
        Math.min(span.end, log.next) - Math.max(span.start, log.next - 1800000),
      );
  }
  const migrated = {};
  let count = 0;
  for (const row of Object.values(totals)) {
    if (!permitted(row.url)) continue;
    migrated[indexKey(count++)] = row.url;
    migrated[pageKey(row.url)] = { title: row.title, ms: row.ms };
  }
  log = {
    owner,
    next: log.next,
    minutes: log.minutes ?? 30,
    count,
    lastInput: log.lastInput ?? log.inputs?.at(-1),
    pending: log.pending,
  };
  await store.set({ ...migrated, activityLog: log });
  return log;
}
async function credit(log, page, start, end) {
  if (end <= start) return;
  const key = pageKey(page.url);
  const prior = (await store.get(key))[key];
  const ms = end - Math.max(start, prior?.through ?? start);
  if (ms <= 0) return;
  // A worker can stop after the row is saved but before its session timestamp advances.
  const writes = {
    [key]: { title: page.title, ms: (prior?.ms ?? 0) + ms, through: end },
  };
  if (!prior) {
    writes[indexKey(log.count++)] = page.url;
    writes.activityLog = log;
  }
  await store.set(writes);
}
async function sendPending(binding, pending, publish) {
  if (publishing === pending.id) return;
  publishing = pending.id;
  try {
    await publish(binding, pending);
    await activity(async () => {
      const log = current ?? (await store.get('activityLog')).activityLog;
      if (log?.owner !== bindingKey(binding) || log.pending?.id !== pending.id) return;
      delete log.pending;
      await store.set({ activityLog: log });
    });
  } catch {
    // A send or acknowledgement write can fail. The next alarm retries the durable report ID.
  } finally {
    if (publishing === pending.id) publishing = undefined;
  }
}
export async function observe(now = Date.now(), inputTab, options = {}) {
  const { recap, binding, recapMinutes, blockedSites = [] } = await preferences();
  const owner = bindingKey(binding);
  if (!recap || !owner) return { pages: [] };
  const minutes = browserRecapMinutes.includes(recapMinutes)
    ? recapMinutes
    : browserRecapMinutes[0];
  const windowMs = minutes * 60000;
  const permitted = (url) =>
    url.length <= browserPageUrlLimit &&
    (!blockedSites.length || !blockedSite(new URL(url).hostname, blockedSites));
  let log = current?.owner === owner ? current : await loadWindow(owner, permitted);
  const previous =
    lastSegment === undefined ? (await session.get('activeSegment')).activeSegment : lastSegment;
  const oldPage =
    previous?.owner === owner &&
    previous.page &&
    now >= previous.at &&
    now - previous.at <= maxGap &&
    permitted(previous.page.url)
      ? previous.page
      : null;
  let dirty = false;
  if (options.prune && log) {
    const entries = await directory(log.count);
    const remove = Object.entries(entries)
      .filter(([, url]) => !permitted(url))
      .flatMap(([index, url]) => [index, pageKey(url)]);
    if (remove.length) await store.remove(remove);
  }
  const restart = !log || log.minutes !== minutes || now < log.next - windowMs;
  if (restart || now >= log.next) {
    let end = now;
    let entries;
    if (!restart) {
      end = log.next;
      if (oldPage) await credit(log, oldPage, Math.max(previous.at, end - windowMs), end);
      if (now < end + windowMs && log.lastInput >= end - windowMs && log.lastInput < end) {
        entries = await directory(log.count);
        const pages = rankedPages(await rows(entries, permitted));
        if (pages.length)
          log.pending = {
            id: crypto.randomUUID(),
            start: new Date(end - windowMs).toISOString(),
            end: new Date(end).toISOString(),
            pages,
          };
      }
    }
    log = {
      owner,
      minutes,
      next: end + (1 + Math.floor((now - end) / windowMs)) * windowMs,
      count: 0,
      pending: log?.pending,
      lastInput: log?.lastInput,
      clearCount: log?.count,
    };
    if (log.clearCount) {
      await store.set({ activityLog: log });
      await clearRows(entries ?? (await directory(log.clearCount)));
    }
    delete log.clearCount;
    dirty = true;
  }
  current = log;
  if (oldPage) await credit(log, oldPage, Math.max(previous.at, log.next - windowMs), now);
  const page = await focused(blockedSites).catch(() => null);
  if (page && inputTab === page.tabId) {
    log.lastInput = now;
    dirty = true;
  }
  if (log.pending) {
    const end = Date.parse(log.pending.end);
    const period = end - Date.parse(log.pending.start);
    if (
      now - end >= period ||
      log.lastInput < now - period ||
      log.pending.pages.some((p) => !permitted(p.url))
    ) {
      delete log.pending;
      dirty = true;
    }
  }
  if (dirty) await store.set({ activityLog: log });
  if (page) {
    lastSegment = { owner, page, at: now };
    await session.set({ activeSegment: lastSegment });
  } else {
    if (previous) await session.remove('activeSegment');
    lastSegment = null;
  }
  if (options.publish && log.pending) void sendPending(binding, log.pending, options.publish);
  if (options.preview)
    return {
      pages:
        log.lastInput >= log.next - windowMs
          ? rankedPages(await rows(await directory(log.count), permitted))
          : [],
    };
}
export async function resetActivity() {
  await chrome.alarms.clear('hi-browsing');
  const log = current ?? (await store.get('activityLog')).activityLog;
  await clearRows(await directory(Math.max(log?.count ?? 0, log?.clearCount ?? 0)));
  await store.remove('activityLog');
  await session.remove('activeSegment');
  current = undefined;
  lastSegment = undefined;
  activitySettingsChanged();
}
export async function startActivity() {
  activitySettingsChanged();
  if (!(await chrome.alarms.get('hi-browsing')))
    await chrome.alarms.create('hi-browsing', { periodInMinutes: 0.5 });
  await observe();
}
