import { browserRecapMinutes } from '@hi-harness/contracts/browser-activity';
import { call, errorText, translate, webUrl } from './shared.js';
import { siteHostname, blockedSite } from './index.ts';
const $ = (id) => document.getElementById(id);
let prefs;
const t = (k) => translate(prefs?.lang, k);
function state(err) {
  $('status').textContent = err ? errorText(prefs?.lang, err.message) : '';
}
async function sites() {
  const blocked = await call('siteSettings');
  $('sites').replaceChildren();
  $('siteCount').textContent = String(blocked.length);
  for (const domain of blocked) {
    const row = document.createElement('li'),
      label = document.createElement('span'),
      remove = document.createElement('button');
    label.textContent = domain;
    remove.className = 'quiet';
    remove.textContent = t('unblock');
    remove.onclick = () => change(domain, false);
    row.append(label, remove);
    $('sites').append(row);
  }
  const win = await chrome.windows.getCurrent(),
    [tab] = await chrome.tabs.query({ active: true, windowId: win.id }),
    url = webUrl(tab?.url);
  $('site').hidden = !url || tab.incognito;
  if (url && !tab.incognito) {
    const match = blockedSite(url.hostname, blocked);
    $('site').textContent = t(match ? 'unblockCurrent' : 'blockCurrent') + ' · ' + url.hostname;
    $('site').onclick = () => change(match || url.hostname, !match);
  }
}
async function change(domain, block) {
  try {
    await call('setSiteBlocked', { domain, block });
    $('origin').value = '';
    await sites();
    state();
  } catch (e) {
    state(e);
  }
}
$('siteForm').onsubmit = (e) => {
  e.preventDefault();
  const domain = siteHostname($('origin').value);
  if (domain) void change(domain, true);
  else state(Error('invalidSite'));
};
async function recap() {
  const { pages = [] } = await call('recapData');
  $('recent').replaceChildren();
  for (const p of pages) {
    const row = document.createElement('div'),
      a = document.createElement('a'),
      duration = document.createElement('small');
    row.className = 'activityRow';
    a.href = p.url;
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
    a.textContent = p.title || p.url;
    a.title = p.url;
    duration.textContent = Math.floor(p.seconds / 60) + 'm ' + (p.seconds % 60) + 's';
    row.append(a, duration);
    $('recent').append(row);
  }
  if (!pages.length) $('recent').textContent = t('noActivity');
}
const help = $('recapHelpControl'),
  helpButton = $('recapHelpButton');
function showHelp() {
  const tip = $('recapTip');
  tip.hidden = false;
  tip.classList.toggle(
    'below',
    help.getBoundingClientRect().top - $('settingsView').getBoundingClientRect().top <
      tip.offsetHeight,
  );
}
function hideHelp() {
  $('recapTip').hidden = true;
}
help.onpointerenter = showHelp;
help.onpointerleave = hideHelp;
helpButton.onfocus = helpButton.onclick = showHelp;
helpButton.onblur = hideHelp;
helpButton.onkeydown = (e) => {
  if (e.key === 'Escape') hideHelp();
};

function intervalLabel(minutes, compact = false) {
  const [unit, value] =
    minutes < 60
      ? ['minute', minutes]
      : minutes < 1440
        ? ['hour', minutes / 60]
        : minutes < 10080
          ? ['day', 1]
          : ['week', 1];
  return new Intl.NumberFormat(prefs.lang, {
    style: 'unit',
    unit,
    unitDisplay: compact ? 'short' : 'long',
  }).format(value);
}
const slider = $('recapInterval');
slider.max = String(browserRecapMinutes.length - 1);
function previewInterval() {
  const index = slider.valueAsNumber;
  const label = intervalLabel(browserRecapMinutes[index]);
  $('recapValue').value = label;
  slider.setAttribute('aria-valuetext', label);
  slider.style.setProperty('--filled', (index / Number(slider.max)) * 100 + '%');
}
let recapExpanded = true;
$('recapDisclosure').onclick = () => {
  recapExpanded = !recapExpanded;
  renderRecapControls();
};
function renderRecapControls() {
  $('recap').checked = prefs.recap;
  if (!prefs.recap) recapExpanded = true;
  $('recapDisclosure').disabled = !prefs.recap;
  $('recapDisclosure').setAttribute('aria-expanded', String(!!prefs.recap && recapExpanded));
  $('recapOptions').hidden = !prefs.recap || !recapExpanded;
  if (!prefs.recap) $('report').open = false;
  slider.value = String(Math.max(0, browserRecapMinutes.indexOf(prefs.recapMinutes)));
  $('recapTicks').replaceChildren(
    ...browserRecapMinutes.map((minutes) => {
      const tick = document.createElement('span');
      tick.textContent = intervalLabel(minutes, true);
      return tick;
    }),
  );
  previewInterval();
}
chrome.storage.onChanged.addListener((changes, area) => {
  if (!prefs || area !== 'local' || (!changes.recap && !changes.recapMinutes)) return;
  if (changes.recap) prefs.recap = !!changes.recap.newValue;
  if (changes.recapMinutes) prefs.recapMinutes = changes.recapMinutes.newValue;
  renderRecapControls();
});
slider.oninput = previewInterval;
slider.onchange = async () => {
  const minutes = browserRecapMinutes[slider.valueAsNumber];
  slider.disabled = true;
  try {
    await call('recapInterval', { minutes });
    prefs.recapMinutes = minutes;
    if ($('report').open) await recap();
    state();
  } catch (err) {
    state(err);
  } finally {
    slider.disabled = false;
    renderRecapControls();
  }
};
$('recap').onchange = async (e) => {
  const on = e.target.checked;
  $('recap').disabled = true;
  try {
    if (on && !prefs.binding) throw Error('pairFirst');
    if (on && !(await chrome.permissions.request({ permissions: ['idle'] }))) throw Error('denied');
    await call('toggleRecap', { on });
    prefs.recap = on;
    state();
  } catch (err) {
    state(err);
  } finally {
    $('recap').disabled = false;
    renderRecapControls();
  }
};
$('report').ontoggle = () => {
  if ($('report').open && prefs?.recap) void recap().catch(state);
};
$('mode').onchange = (e) => call('mode', { mode: e.target.value }).catch(state);
$('refresh').onclick = () => recap().catch(state);

async function fileAccess() {
  const allowed = await chrome.extension.isAllowedFileSchemeAccess();
  $('fileAccess').textContent = t(allowed ? 'fileAccessOn' : 'fileAccessOpen');
  $('fileAccess').title = t('fileAccessNeeded');
}
$('fileAccess').onclick = () =>
  chrome.tabs.create({ url: 'chrome://extensions/?id=' + chrome.runtime.id });
window.addEventListener('focus', () => {
  if (!$('settingsView').hidden) void fileAccess();
});
async function init() {
  prefs = await call('prefs');
  await fileAccess();
  $('mode').value = prefs.mode;
  renderRecapControls();
  $('link').hidden = !prefs.binding;
  $('identity').textContent = prefs.binding
    ? [prefs.binding.label, prefs.binding.account, prefs.binding.agent].join(' · ')
    : '';
  await sites();
  if (prefs.recap && $('report').open) await recap();
}
export { init as refreshSettings };
