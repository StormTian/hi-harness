import { readingPreview } from './page-preview.js';
import { browserRecapMinutes } from '@hi-harness/contracts/browser-activity';
import {
  store,
  session,
  language,
  translate,
  bindingKey,
  keyFor,
  updateSelectionDraft,
  main,
  pageUrl,
} from './shared.js';
import { request as nativeRequest, nativeClient } from './native.js';
import { clearPanelWatches, watchPanel } from './panel-watches.js';
import { clearSelectionWatches, followSelection } from './selection-watches.js';
const request = (op, binding, data, update) =>
  stateChannel && binding?.grant && binding.grant === channelGrant
    ? stateChannel.request(op, binding, data, update)
    : nativeRequest(op, binding, data, update);
import { siteHostname, blockedSite } from './index.ts';
import {
  activity,
  activitySettingsChanged,
  closedTab,
  observe,
  resetActivity,
  signal,
  startActivity,
} from './activity.js';
const publish = (b, v) => request('activity', b, v);
let routing = Promise.resolve();
function browserTarget(binding, change, carryDraft = false, from) {
  const slot = 'browser-target:' + bindingKey(binding);
  const result = routing.then(async () => {
    let previous = (await session.get(slot))[slot];
    let temporary = previous?.temporary ?? { kind: 'temporary', key: crypto.randomUUID() };
    if (previous?.dest.kind === 'goal') {
      // Return to the shared side chat without moving or resending the old Goal's draft.
      previous = { temporary, dest: temporary };
      await session.set({ [slot]: previous });
    }
    // A delayed receipt must respect a conversation the user chose while the message was in flight.
    if (from && previous && keyFor(binding, previous.dest) !== keyFor(binding, from))
      return previous;
    const updates = {};
    if (change?.kind === 'resume') {
      // Keep the original draft slot when a browser-created chat is reopened in this session.
      const saved = 'sidechat-route:' + bindingKey(binding) + '/' + change.id;
      const key = (await session.get(saved))[saved] ?? change.id;
      temporary = await request('resumeSidechat', binding, {
        id: change.id,
        destination: { kind: 'temporary', key },
      });
      if (bindingKey((await store.get('binding')).binding) !== bindingKey(binding))
        throw Error('changed');
      change = temporary;
    }
    if (change?.kind === 'new') {
      // Concurrent selections of the same menu entry open one shared draft.
      if (previous && change.key !== temporary.key) return previous;
      if (previous) {
        const oldSlot = 'draft:' + keyFor(binding, temporary);
        const failed = 'selection-drafts:' + keyFor(binding, temporary);
        const saved = await session.get([oldSlot, failed]);
        const draft = saved[oldSlot];
        // A failed submission can still be retried in this draft under its original request ID.
        if (draft?.pending || saved[failed]?.length) throw Error('pendingSidechat');
        temporary = { kind: 'temporary', key: crypto.randomUUID() };
        if (carryDraft && draft && (draft.text || draft.passage || draft.images?.length)) {
          updates['draft:' + keyFor(binding, temporary)] = draft;
          updates[oldSlot] = null;
        }
      }
      change = temporary;
    }
    if (change?.kind === 'temporary' && change.key !== temporary.key) throw Error('changed');
    const value = { temporary, dest: change ?? previous?.dest ?? temporary };
    if (!previous || (change && keyFor(binding, change) !== keyFor(binding, previous.dest))) {
      await session.set({ ...updates, [slot]: value });
      if (previous)
        void chrome.runtime.sendMessage({ type: 'browserTargetChanged' }).catch(() => {
          /* No floating editor is open. */
        });
    }
    return value;
  });
  routing = result.catch(() => {});
  return result;
}
// Commit only if the grant observed when this action started is still current.
async function replaceBinding(previous, next) {
  let cleanup;
  await navigator.locks.request('hi-browser-binding', async () => {
    const { binding } = await store.get('binding');
    if (binding?.grant !== previous?.grant) throw Error('changed');
    await store.set({ binding: next, recap: false });
    cleanup = activity(resetActivity);
  });
  await cleanup;
}
const prefs = async (tabId, checkDesktop = false) => {
  const v = await store.get(['binding', 'mode', 'recap', 'uiLanguage', 'recapMinutes']);
  return {
    ...(checkDesktop && { desktopConnected: await selectionDesktopConnected(v.binding) }),
    binding: v.binding
      ? {
          instance: v.binding.instance,
          scope: v.binding.scope,
          account: v.binding.account,
          agent: v.binding.agent,
          label: v.binding.label,
        }
      : null,
    uiLanguage: v.uiLanguage ?? 'auto',
    lang: language(v.uiLanguage),
    mode: v.mode || 'dot',
    ...(v.binding ? await browserTarget(v.binding) : { dest: main }),
    tabId,
    recap: !!v.recap,
    recapMinutes: browserRecapMinutes.includes(v.recapMinutes)
      ? v.recapMinutes
      : browserRecapMinutes[0],
    goals: [], // Older selection editors expect this field.
  };
};
const validDest = (d) =>
  d?.kind === 'main' ||
  (d?.kind === 'temporary' && typeof d.key === 'string' && /^[a-f\d-]{36}$/i.test(d.key));
const pagePatterns = ['http://*/*', 'https://*/*', 'file:///*'];
const publicTab = (s) => s.tab && s.frameId === 0 && !s.tab.incognito && pageUrl(s.url);
async function assertSite(rawUrl) {
  const url = pageUrl(rawUrl);
  if (!url) throw Error('privateSite');
  if (url.protocol === 'file:') {
    if (!(await chrome.extension.isAllowedFileSchemeAccess())) throw Error('fileAccessNeeded');
    return;
  }
  const { blockedSites = [] } = await store.get('blockedSites');
  if (blockedSite(url.hostname, blockedSites)) throw Error('siteBlocked');
}
async function refreshTabs(domain, patterns = pagePatterns) {
  const { blockedSites = [] } = await store.get('blockedSites');
  const tabs = await chrome.tabs.query({ url: patterns });
  await Promise.allSettled(
    tabs.map(async (tab) => {
      const url = pageUrl(tab.url);
      if (!url || tab.incognito || (domain && !blockedSite(url.hostname, [domain]))) return;
      const check = () => chrome.tabs.sendMessage(tab.id, { type: 'permissionsChanged' });
      if (blockedSite(url.hostname, blockedSites)) {
        await check();
        return;
      }
      try {
        if ((await check())?.enabled) return;
      } catch {
        /* A tab opened before installation has no receiver yet. */
      }
      await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['content.js'] });
      await check();
    }),
  );
}
async function boot() {
  await Promise.all([
    store.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' }),
    session.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' }),
    chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }),
  ]);
  if (
    (await store.get('recap')).recap &&
    (await chrome.permissions.contains({ permissions: ['idle'] }))
  )
    await activity(startActivity);
}
chrome.runtime.onInstalled.addListener(async () => {
  await store.remove(['destination', 'goals']);
  await chrome.contextMenus.removeAll();
  const menuLanguage = language((await store.get('uiLanguage')).uiLanguage);
  for (const [id, key] of [
    ['chat', 'chat'],
    ['remember', 'remember'],
  ])
    chrome.contextMenus.create({
      id,
      title: translate(menuLanguage, key),
      contexts: ['selection'],
      documentUrlPatterns: pagePatterns,
    });
  const legacy = await chrome.scripting.getRegisteredContentScripts({ ids: ['hi-selection'] });
  if (legacy.length) await chrome.scripting.unregisterContentScripts({ ids: ['hi-selection'] });
  await boot();
  await refreshTabs();
});
chrome.runtime.onStartup.addListener(async () => {
  await boot();
  const { uiLanguage } = await store.get('uiLanguage');
  await updateMenuLanguage(language(uiLanguage));
});
self.addEventListener('languagechange', async () => {
  const { uiLanguage } = await store.get('uiLanguage');
  if (!uiLanguage) await updateLanguage(language());
});
chrome.permissions.onAdded.addListener(({ origins }) => {
  if (origins?.length) void refreshTabs(undefined, origins);
});
chrome.permissions.onRemoved.addListener((removed) => {
  // Tabs where host access was just removed may no longer be queryable by URL.
  if (removed.origins?.length) void sendToPageTabs({ type: 'permissionsChanged' }, {});
  void activity(async () => {
    await resetActivity();
    if (removed.permissions?.includes('idle')) await store.set({ recap: false });
    else if ((await store.get('recap')).recap) await startActivity();
  });
});
const panels = new Set();
function announce(type, data) {
  for (const p of panels)
    try {
      p.postMessage({ type, ...data });
    } catch {}
}
async function stage(tab, passage, dest, action, text = '', owner, command, taskReference) {
  if (tab.incognito) throw Error('privateSite');
  const { binding } = await store.get('binding');
  if (owner !== undefined && owner !== bindingKey(binding)) throw Error('changed');
  await session.set({
    ['incoming:' + tab.windowId]: {
      instance: bindingKey(binding),
      tabId: tab.id,
      passage,
      dest: binding ? (validDest(dest) ? dest : (await browserTarget(binding)).dest) : undefined,
      action,
      text,
      command,
      taskReference,
      id: crypto.randomUUID(),
    },
  });
  announce('incoming');
}
async function openWithPassage(
  tab,
  passage,
  dest,
  action,
  text = '',
  alreadyOpen = false,
  command,
) {
  const opening =
    alreadyOpen ||
    chrome.sidePanel.open({ windowId: tab.windowId }).then(
      () => true,
      () => false,
    );
  if (!(await opening)) throw Error('panelUnavailable');
  const material = await capturePage(tab.id, passage);
  if (!passage.locator && material.currentSelection !== passage.quote) throw Error('selectText');
  return stage(tab, material, dest, action, text, undefined, command);
}
chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (
    !tab ||
    tab.incognito ||
    (info.frameId && info.frameId !== 0) ||
    !pageUrl(info.pageUrl) ||
    !info.selectionText
  )
    return;
  const now = new Date().toISOString();
  const p = {
    url: info.pageUrl,
    title: tab.title || '',
    quote: info.selectionText.trim().slice(0, 12000),
    selectedAt: now,
    captureTime: now,
  };
  void openWithPassage(
    tab,
    p,
    undefined,
    info.menuItemId === 'remember' ? 'remember' : 'chat',
  ).catch(() => {});
});
async function updateMenuLanguage(lang) {
  await Promise.all(
    ['chat', 'remember'].map((id) =>
      chrome.contextMenus.update(id, { title: translate(lang, id) }),
    ),
  );
}
async function sendToPageTabs(message, query = { url: pagePatterns }) {
  const tabs = await chrome.tabs.query(query);
  await Promise.allSettled(
    tabs
      .filter((tab) => tab.id && !tab.incognito)
      .map((tab) => chrome.tabs.sendMessage(tab.id, message)),
  );
}
async function updateLanguage(lang) {
  await Promise.all([sendToPageTabs({ type: 'uiLanguage', lang }), updateMenuLanguage(lang)]);
}
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
  activitySettingsChanged(changes);
  if (changes.binding) {
    clearSelectionWatches();
    const { oldValue, newValue } = changes.binding;
    if (oldValue?.grant !== newValue?.grant || bindingKey(oldValue) !== bindingKey(newValue))
      clearPanelWatches();
    void connectStateChannel();
  }
  if (changes.mode)
    void sendToPageTabs({ type: 'selectionMode', mode: changes.mode.newValue ?? 'dot' });
  if (changes.uiLanguage) void updateLanguage(language(changes.uiLanguage.newValue));
  if (changes.recap) void sendToPageTabs({ type: 'recapChanged', on: !!changes.recap.newValue });
});
chrome.commands.onCommand.addListener((cmd, tab) => {
  if (cmd === 'open-chat' && tab?.id) void chrome.sidePanel.open({ tabId: tab.id });
});
const captureScripts = {
  selection: ['selection-capture.js', 'hiHarnessSelectedPassage'],
  viewport: ['viewport.js', 'hiHarnessViewport'],
  document: ['extract.js', 'hiHarnessSnapshot'],
};
// Call only after validating the site. Each caller rechecks its own tab or window after capture.
async function readDocument(tabId, url, scope, includeLocator, documentId) {
  try {
    const [file, name] = captureScripts[scope];
    const read = (target) =>
      chrome.scripting.executeScript({
        target,
        func: (url, name, locate) =>
          location.href === url ? (globalThis[name]?.(locate) ?? false) : null,
        args: [url, name, includeLocator],
      });
    const target = documentId ? { tabId, documentIds: [documentId] } : { tabId };
    let [value] = await read(target);
    if (value?.result === false) {
      // Load once in this document's isolated world, even across service worker restarts.
      const target = { tabId, documentIds: [value.documentId] };
      await chrome.scripting.executeScript({ target, files: [file] });
      [value] = await read(target);
    }
    if (!value || value.result === null) throw Error('changed');
    if (!value.result) throw Error('captureFailed');
    return value;
  } catch (e) {
    if (e.message === 'changed') throw e;
    if (documentId) {
      // An expired document and a failed extraction have distinct outcomes. Check identity only on failure.
      const [current] = await chrome.scripting.executeScript({
        target: { tabId },
        func: () => null,
      });
      if (current?.documentId !== documentId) throw Error('changed');
    }
    throw Error('captureFailed');
  }
}
async function capturePage(tabId, passage, scope = 'selection') {
  if (!tabId) throw Error('privateSite');
  const tab = await chrome.tabs.get(tabId);
  if (tab.incognito || tab.url !== passage.url) throw Error('changed');
  await assertSite(tab.url);
  const { result, documentId } = await readDocument(tabId, passage.url, scope, !passage.locator);
  if ((await chrome.tabs.get(tabId)).url !== passage.url) throw Error('changed');
  await assertSite(passage.url);
  return {
    ...passage,
    browserTab: { ...tabInfo(tab), documentId },
    currentSelection: (result.quote || '').slice(0, 12000),
    ...(result.locator && (result.quote === passage.quote || !passage.quote)
      ? { locator: result.locator }
      : {}),
    captureTime: result.snapshot?.at ?? passage.captureTime ?? new Date().toISOString(),
    ...(result.snapshot ? { snapshot: result.snapshot } : {}),
  };
}
function tabInfo(tab) {
  return {
    tabId: tab.id,
    windowId: tab.windowId,
    url: tab.url,
    title: (tab.title || '').slice(0, 1000),
    at: new Date().toISOString(),
  };
}
let stateChannel,
  channelReady,
  channelGrant,
  channelGeneration = 0;
async function readBrowser(message, binding) {
  const { includeContent, windowId, expectedTabId, operation } = message;
  const win =
    windowId === undefined
      ? await chrome.windows.getLastFocused({ windowTypes: ['normal'] }).catch(() => null)
      : await chrome.windows.get(windowId).catch(() => null);
  if (!win || win.type !== 'normal' || win.incognito) return { status: 'no_accessible_page' };
  const tab = await currentPage(win.id).catch(() => null);
  if (tab && expectedTabId !== undefined && tab.id !== expectedTabId)
    return { status: 'page_changed' };
  if (!tab) return { status: 'no_accessible_page' };
  const info = { ...tabInfo(tab), windowFocused: !!win.focused };
  if (message.url && message.url !== tab.url) return { status: 'page_changed' };
  if (operation && operation !== 'read' && operation !== 'read_viewport') {
    try {
      const documentId = message.documentId;
      const target = {
        tabId: tab.id,
        ...(documentId ? { documentIds: [documentId] } : { frameIds: [0] }),
      };
      const [frame] = await chrome.scripting.executeScript({
        target,
        func: readingPreview,
        args: [
          message,
          tab.url,
          bindingKey(binding),
          operation === 'preview'
            ? translate(language((await store.get('uiLanguage')).uiLanguage), 'restoreReading')
            : '',
        ],
      });
      return { ...frame.result, tab: { ...info, documentId: frame.documentId } };
    } catch {
      return { status: 'page_changed' };
    }
  }
  if (!includeContent && operation !== 'read_viewport') return { tab: info };
  try {
    const { result, documentId } = await readDocument(
      tab.id,
      tab.url,
      operation === 'read_viewport' ? 'viewport' : 'document',
      false,
      message.documentId,
    );
    const current = await currentPage(win.id);
    if (!current || current.id !== tab.id || current.url !== tab.url)
      return { status: 'page_changed' };
    return {
      tab: { ...info, documentId },
      ...(operation === 'read_viewport'
        ? { viewport: result.viewport }
        : { snapshot: result.snapshot }),
      selection: result.quote,
    };
  } catch (e) {
    return {
      status:
        e.message === 'changed'
          ? 'page_changed'
          : e.message === 'siteBlocked'
            ? 'no_accessible_page'
            : 'capture_unavailable',
    };
  }
}
async function connectStateChannel(currentBinding) {
  const version = ++channelGeneration;
  const binding = currentBinding ?? (await store.get('binding')).binding;
  if (version !== channelGeneration || (stateChannel && channelGrant === binding?.grant)) return;
  const old = stateChannel;
  stateChannel = undefined;
  channelGrant = undefined;
  old?.close();
  void chrome.alarms.clear('hi-state-reconnect');
  if (!binding) return;
  const link = nativeClient();
  let ready;
  channelReady = new Promise((resolve) => {
    ready = resolve;
  });
  stateChannel = link;
  channelGrant = binding.grant;
  void link
    .request('stateChannel', binding, {}, (message) => {
      if (stateChannel !== link) return;
      if (message.ready === true) ready(true);
      if (!message.requestId) return;
      const changed = message.taskChanged;
      const response = changed
        ? (async () => {
            announce('taskChanged', { id: changed.id });
            const win = await chrome.windows.getLastFocused({ windowTypes: ['normal'] });
            if (!win.focused || win.incognito || !Number.isInteger(win.id)) return false;
            const tab = await currentPage(win.id);
            if (stateChannel !== link || tab?.url !== changed.url) return false;
            return (
              (await chrome.tabs.sendMessage(
                tab.id,
                { type: 'taskChanged', ...changed, owner: bindingKey(binding) },
                { frameId: 0 },
              )) === true
            );
          })().catch(() => false)
        : readBrowser(message, binding);
      void response
        .then((value) => {
          if (stateChannel === link)
            return link.request('stateResult', binding, { requestId: message.requestId, value });
        })
        .catch(() => {});
    })
    .catch(() => {})
    .finally(() => {
      ready(false);
      if (stateChannel !== link) return;
      stateChannel = undefined;
      channelGrant = undefined;
      link.close();
      void chrome.alarms.create('hi-state-reconnect', { delayInMinutes: 0.5 });
    });
}
// A saved pairing can outlive its desktop. Use the authenticated channel handshake on click.
async function selectionDesktopConnected(binding) {
  if (!binding) return false;
  if (!stateChannel || channelGrant !== binding.grant) await connectStateChannel(binding);
  const link = stateChannel;
  if (!link || channelGrant !== binding.grant) return false;
  let timer;
  try {
    const timeout = new Promise((resolve) => {
      timer = setTimeout(resolve, 2500, false);
    });
    return (await Promise.race([channelReady, timeout])) && stateChannel === link;
  } finally {
    clearTimeout(timer);
  }
}
async function currentPage(windowId) {
  if (!Number.isInteger(windowId)) return null;
  const [tab] = await chrome.tabs.query({ active: true, windowId });
  if (!pageUrl(tab?.url) || tab.incognito) return null;
  try {
    await assertSite(tab.url);
  } catch (e) {
    if (e.message === 'siteBlocked' || e.message === 'fileAccessNeeded') return null;
    throw e;
  }
  return tab;
}
async function handle(m, s) {
  const page = !!s.tab && !s.url?.startsWith(chrome.runtime.getURL(''));
  const surface = !page && s.url === chrome.runtime.getURL('panel.html');
  if (s.id !== chrome.runtime.id || (!surface && !publicTab(s))) throw Error('forbidden');
  if (m.op === 'goals') return { goals: [] }; // Older panels and selection editors.
  if (
    page &&
    ![
      'prefs',
      'selectionPrefs',
      'input',
      'sendSelection',
      'remember',
      'todo',
      'taskReceipt',
      'followTask',
      'choose',
      'pairUI',
      'openConnectionPanel',
    ].includes(m.op)
  )
    throw Error('forbidden');
  const d = m.data || {};
  if (m.op === 'openConnectionPanel' && page) {
    const windowId = s.tab.windowId;
    await chrome.sidePanel.open({ windowId });
    // The panel may already be open or still loading in this window.
    await session.set({ ['open-connection:' + windowId]: Date.now() });
    return;
  }
  if (m.op === 'pairUI' && page)
    return openWithPassage(
      s.tab,
      d.passage,
      d.dest,
      d.action || 'chat',
      d.text,
      d.panelOpened === true,
      d.command,
    );
  const opening =
    page && m.op === 'sendSelection'
      ? d.panelOpened === true ||
        chrome.sidePanel.open({ windowId: s.tab.windowId }).then(
          () => true,
          () => false,
        )
      : false;
  if (m.op === 'input' && page) {
    // The sampler checks the focused tab, blocked sites and origin permission together.
    signal(s.tab.id);
    return;
  }
  if (page) await assertSite(s.url);
  if (m.op === 'selectionPrefs') {
    const { mode, uiLanguage, recap } = await store.get(['mode', 'uiLanguage', 'recap']);
    return { mode: mode ?? 'dot', lang: language(uiLanguage), recap: !!recap };
  }
  if (m.op === 'prefs') {
    const active = page
      ? s.tab
      : d.windowId !== undefined
        ? (await chrome.tabs.query({ active: true, windowId: d.windowId }))[0]
        : undefined;
    return {
      ...(await prefs(active?.id, page && d.checkDesktop === true)),
      windowId: active?.windowId ?? d.windowId,
    };
  }
  if (m.op === 'discover') return request('discover');
  if (m.op === 'pair') {
    const { binding: b } = await store.get('binding');
    const { instance, scope, ticket } = d;
    if (b) {
      if (b.instance === instance && b.grant === ticket) return { state: 'connected' };
      throw Error('changed');
    }
    const bound = await request('pair', { instance }, { scope, ticket });
    if (bound.state === 'waiting') return bound;
    try {
      await replaceBinding(b, bound);
    } catch (error) {
      if (error.message === 'changed') {
        if ((await store.get('binding')).binding?.grant === bound.grant)
          return { state: 'connected' };
        await nativeRequest('revoke', bound, {}).catch(() => {
          /* The obsolete grant is never retained locally. */
        });
      }
      throw error;
    }
    return { state: 'connected' };
  }
  if (m.op === 'disconnect') {
    const { binding: b } = await store.get('binding');
    if (!b) return { revoked: true };
    if (d.owner !== bindingKey(b)) throw Error('changed');
    await replaceBinding(b, null);
    // A separate one-shot request can finish after the old state channel has closed.
    try {
      const reply = await nativeRequest('revoke', b, {});
      return { revoked: reply?.revoked === true };
    } catch {
      return { revoked: false };
    }
  }
  if (m.op === 'setLanguage') {
    if (d.language === 'auto') await store.remove('uiLanguage');
    else if (['en', 'zh-CN'].includes(d.language)) await store.set({ uiLanguage: d.language });
    else throw Error('invalid_request');
    return;
  }
  if (m.op === 'recapData')
    return activity(() => observe(Date.now(), undefined, { preview: true }));
  if (m.op === 'recapInterval' && surface) {
    if (!browserRecapMinutes.includes(d.minutes)) throw Error('invalid_request');
    return activity(async () => {
      await store.set({ recapMinutes: d.minutes });
      activitySettingsChanged();
      await observe();
    });
  }
  if (m.op === 'toggleRecap') {
    return activity(async () => {
      if (
        d.on &&
        (!(await store.get('binding')).binding ||
          !(await chrome.permissions.contains({ permissions: ['idle'] })))
      )
        throw Error('pairFirst');
      await resetActivity();
      await store.set({ recap: !!d.on });
      if (d.on) await startActivity();
    });
  }
  if (m.op === 'siteSettings') return (await store.get('blockedSites')).blockedSites || [];
  if (m.op === 'setSiteBlocked') {
    const domain = typeof d.domain === 'string' && siteHostname(d.domain);
    if (!domain || typeof d.block !== 'boolean') throw Error('invalidSite');
    const changed = await activity(async () => {
      const { blockedSites = [] } = await store.get('blockedSites');
      if (blockedSites.includes(domain) === d.block) return false;
      const next = blockedSites.filter((site) => site !== domain);
      if (d.block) next.push(domain);
      await store.set({ blockedSites: next.sort() });
      activitySettingsChanged({ blockedSites: { newValue: next } });
      await observe(Date.now(), undefined, { prune: d.block });
      return true;
    });
    if (changed) await refreshTabs(domain);
    return;
  }
  if (m.op === 'currentPage') {
    const tab = await currentPage(d.windowId);
    return tab
      ? { ...tabInfo(tab), host: new URL(tab.url).hostname, favIconUrl: tab.favIconUrl }
      : null;
  }
  if (m.op === 'mode') {
    if (!['dot', 'bar', 'off'].includes(d.mode)) throw Error('invalid_request');
    await store.set({ mode: d.mode });
    return;
  }
  const { binding: b } = await store.get('binding');
  if (!b) throw Error('pairFirst');
  if (d.owner !== undefined && d.owner !== bindingKey(b)) throw Error('changed');
  if (m.op === 'choose') {
    if (
      !(
        validDest(d.dest) ||
        (surface &&
          d.dest?.kind === 'resume' &&
          validDest({ kind: 'temporary', key: d.dest.id })) ||
        (d.dest?.kind === 'new' && validDest({ kind: 'temporary', key: d.dest.key }))
      )
    )
      throw Error('not_found');
    return browserTarget(b, d.dest, page, validDest(d.from) ? d.from : undefined);
  }
  if (surface && d.owner === bindingKey(b) && m.op === 'sidechats')
    return request('sidechats', b, { cursor: d.cursor });
  if (
    surface &&
    d.owner === bindingKey(b) &&
    ['sidechatModels', 'selectSidechatModel'].includes(m.op)
  ) {
    const target = (await browserTarget(b)).dest;
    if (target.kind !== 'temporary' || d.dest?.kind !== 'temporary' || d.dest.key !== target.key)
      throw Error('changed');
    if (m.op === 'sidechatModels') return request(m.op, b, { destination: target });
    const result = await request(m.op, b, {
      destination: target,
      profileId: d.profileId,
      model: d.model,
    });
    announce('sidechatSelection');
    return result;
  }
  if (surface && m.op === 'uploadImage') return request('uploadImage', b, d.payload);
  if (surface && m.op === 'openFileLink' && d.owner === bindingKey(b)) {
    const { url } = await request('fileLink', b, d.payload).catch((error) => {
      if (error.message === 'not_found') throw Error('fileUnavailable');
      throw error;
    });
    if (!pageUrl(url) || new URL(url).protocol !== 'file:') throw Error('fileUnavailable');
    if (bindingKey((await store.get('binding')).binding) !== d.owner) throw Error('changed');
    await chrome.tabs.create({ url });
    return;
  }
  if (surface && m.op === 'readImage') {
    const chunks = [];
    const info = await request('readImage', b, d.payload, (part) => chunks.push(part.base64));
    const base64 = chunks.join('');
    if (base64.length !== 4 * Math.ceil(info.size / 3)) throw Error('imageUnavailable');
    return { mime: info.mime, base64 };
  }
  if (m.op === 'history') return request('history', b, d.payload);
  if (m.op === 'actions' && !page) return request('actions', b, { cursor: d.cursor });
  if (m.op === 'taskReceipt') {
    if (page && d.passage && d.passage.url !== s.url) throw Error('changed');
    const result = await request('taskReceipt', b, d.id ? { id: d.id } : { passage: d.passage });
    return !page || result?.source?.url === s.url ? result : null;
  }
  if (page && m.op === 'followTask') {
    const receipt = await request('taskReceipt', b, { id: d.id });
    if (receipt?.source?.url !== s.url) throw Error('changed');
    await browserTarget(b, main);
    await stage(s.tab, undefined, main, 'followTask', '', bindingKey(b), undefined, {
      id: receipt.id,
      title: receipt.title,
    });
    return;
  }
  if (m.op === 'selection' && !page) {
    const tab = await currentPage(d.windowId);
    if (!tab && d.optional) return null;
    if (!tab) throw Error('selectText');
    const p = await capturePage(tab.id, {
      url: tab.url,
      title: tab.title || '',
      selectedAt: new Date().toISOString(),
    });
    if (!p.currentSelection && d.optional) return null;
    if (!p.currentSelection) throw Error('selectText');
    return { passage: { ...p, quote: p.currentSelection }, tabId: tab.id };
  }
  if (
    m.op === 'viewed' &&
    s.url === chrome.runtime.getURL('panel.html') &&
    d.owner === bindingKey(b)
  )
    return request('viewed', b, d.payload);
  async function submitSelection(op, wire) {
    try {
      return await request(op, b, wire);
    } catch (error) {
      if (!page || !['offline', 'connection_lost', 'native_missing'].includes(error.message))
        throw error;
      const destination = op === 'send' ? wire.destination : d.dest;
      const data = op === 'send' ? { payload: d.payload } : d;
      const slot = 'selection-drafts:' + keyFor(b, destination);
      await updateSelectionDraft(slot, wire.id, {
        id: wire.id,
        at: new Date().toISOString(),
        note: d.note,
        op,
        data: { ...data, owner: bindingKey(b), tabId: s.tab.id },
      });
      throw Error('selectionDraftSaved');
    }
  }
  if (m.op === 'send' || m.op === 'sendSelection') {
    const input = d.payload;
    if (!validDest(input?.destination)) throw Error('changed');
    const slot = 'send:' + bindingKey(b) + ':' + input.id;
    const lastPage = 'page:' + keyFor(b, input.destination);
    const routeSlot = 'browser-target:' + bindingKey(b);
    const stored = await session.get(page ? [slot, lastPage, routeSlot] : [slot, lastPage]);
    async function showAcceptedSelection(receipt) {
      if (!page) return receipt;
      try {
        const from = stored[routeSlot]?.dest;
        const move = from && keyFor(b, from) !== keyFor(b, input.destination);
        const route = await browserTarget(b, move ? input.destination : undefined, false, from);
        if ((await opening) && keyFor(b, route.dest) === keyFor(b, input.destination))
          await stage(s.tab, undefined, input.destination, 'sent', '', d.owner);
      } catch {
        // The desktop already accepted this message. Opening its view cannot make it retryable.
        console.warn('Could not show the accepted selection in the side panel.');
      }
      return receipt;
    }
    let payload = stored[slot];
    if (payload?.receipt) return showAcceptedSelection(payload.receipt);
    if (!payload) {
      if (
        input.destination?.kind === 'temporary' &&
        input.destination.key !== (await browserTarget(b)).temporary.key
      )
        throw Error('changed');
      const explicit = input.passage;
      const current = d.includePage ? await currentPage(d.windowId) : null;
      if (current && d.sourceTabId !== undefined && current.id !== d.sourceTabId)
        throw Error('changed');
      const currentInfo = current ? tabInfo(current) : undefined;
      let source = explicit?.browserTab;
      if (explicit) {
        if (!pageUrl(explicit.url) || (page && explicit.url !== s.url)) throw Error('changed');
        await assertSite(explicit.url);
        const { snapshot: _oldSnapshot, ...reference } = explicit;
        const material = reference.browserTab
          ? reference
          : await capturePage(page ? s.tab.id : d.tabId, reference);
        source = material.browserTab;
        payload = {
          ...input,
          passage: material,
          ...(source ? { tab: source } : {}),
          ...(currentInfo && currentInfo.url !== explicit.url ? { activeTab: currentInfo } : {}),
        };
      } else payload = { ...input };
      const context = currentInfo || source;
      const signature = context
        ? JSON.stringify([context.windowId, context.tabId, context.url, context.title])
        : d.includePage
          ? 'unavailable'
          : 'omitted';
      if (!explicit && d.includePage) {
        if (currentInfo) {
          payload.tab = currentInfo;
          if (stored[lastPage] === signature) payload.samePage = true;
        } else payload.pageUnavailable = true;
      }
      payload.pageStamp = signature;
      await session.set({ [slot]: payload });
    }
    for (const url of new Set([payload.passage?.url, payload.tab?.url, payload.activeTab?.url]))
      if (url) await assertSite(url);
    const { pageStamp, ...wire } = payload;
    const result = await submitSelection('send', wire);
    const passage = payload.passage;
    const sourceTab = passage?.browserTab;
    const selection =
      result.selection &&
      passage?.locator &&
      passage.quote &&
      sourceTab?.documentId &&
      (!page || (s.tab.id === sourceTab.tabId && s.documentId === sourceTab.documentId))
        ? {
            ...result.selection,
            destination: payload.destination,
            tabId: sourceTab.tabId,
            documentId: sourceTab.documentId,
            url: passage.url,
          }
        : undefined;
    await session.set({
      [slot]: { receipt: result, ...(selection ? { selection } : {}) },
      [lastPage]: pageStamp ?? 'legacy',
    });
    if (selection) {
      // The user may already have navigated. Only the document that supplied the quote can receive it.
      void chrome.tabs
        .sendMessage(
          selection.tabId,
          {
            type: 'selectionAccepted',
            id: input.id,
            url: selection.url,
            quote: passage.quote,
            locator: passage.locator,
            selectedAt: passage.selectedAt,
          },
          { documentId: selection.documentId },
        )
        .catch(() => {});
    }
    if (input.destination.kind === 'temporary') announce('sent');
    return showAcceptedSelection(result);
  }
  if (m.op === 'todo' || m.op === 'remember') {
    // A persisted request might already have taken effect in an older desktop. Only check its receipt.
    if (!d.id || (page && d.passage?.url !== s.url)) throw Error('changed');
    try {
      const action = await request(m.op, b, { id: d.id });
      if (!action?.eventId) throw Error('legacy_action');
      return action;
    } catch (error) {
      if (['invalid_request', 'conflict'].includes(error.message)) throw Error('legacy_action');
      throw error;
    }
  }
  throw Error('invalid_request');
}
chrome.runtime.onMessage.addListener((m, s, reply) => {
  handle(m, s).then(
    (data) => reply({ ok: true, data }),
    (e) => reply({ ok: false, code: e.message || 'offline' }),
  );
  return true;
});
chrome.runtime.onConnect.addListener((port) => {
  if (port.name.startsWith('selection:')) {
    const id = port.name.slice('selection:'.length);
    if (
      port.sender?.id === chrome.runtime.id &&
      publicTab(port.sender) &&
      /^[a-f0-9-]{36}$/i.test(id)
    )
      followSelection(port, id, assertSite);
    else port.disconnect();
    return;
  }
  if (
    port.name !== 'conversation' ||
    port.sender?.id !== chrome.runtime.id ||
    !port.sender.url?.startsWith(chrome.runtime.getURL('panel.html'))
  )
    return;
  panels.add(port);
  watchPanel(port, validDest);
  port.onDisconnect.addListener(() => panels.delete(port));
});
chrome.tabs.onActivated.addListener(() => signal());
chrome.tabs.onRemoved.addListener(closedTab);
chrome.tabs.onUpdated.addListener((_id, change, tab) => {
  if (tab.active && change.url) signal();
});
chrome.windows.onFocusChanged.addListener(() => signal());
chrome.idle?.onStateChanged.addListener(() => signal());
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === 'hi-state-reconnect') void connectStateChannel();
  if (alarm.name === 'hi-browsing')
    void activity(() => observe(Date.now(), undefined, { publish }));
});

void connectStateChannel();
