import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { initializeLanguage } from '../../i18n/locale.js';

const broadcastChannel = Object.getOwnPropertyDescriptor(globalThis, 'BroadcastChannel');
let language = 'zh-CN';
let BackgroundBudgetNotice: typeof import('./background-budget.js').BackgroundBudgetNotice;
before(async () => {
  Object.defineProperties(globalThis, {
    window: {
      value: { addEventListener() {}, localStorage: { getItem: () => language } },
      configurable: true,
    },
    BroadcastChannel: { value: undefined, configurable: true },
  });
  // Keep the document absent during import so React Aria uses its server environment.
  ({ BackgroundBudgetNotice } = await import('./background-budget.js'));
  Object.defineProperty(globalThis, 'document', {
    value: { documentElement: { lang: '' } },
    configurable: true,
  });
});
after(() => {
  Reflect.deleteProperty(globalThis, 'window');
  Reflect.deleteProperty(globalThis, 'document');
  if (broadcastChannel) Object.defineProperty(globalThis, 'BroadcastChannel', broadcastChannel);
  else Reflect.deleteProperty(globalThis, 'BroadcastChannel');
});

test('the paused notice shows the denied usage snapshot and its local cycle reset', () => {
  const html = renderToStaticMarkup(
    <BackgroundBudgetNotice
      pause={{
        reason: 'background_budget_exhausted',
        budget: {
          limit: 10_000_000,
          usedTokens: 11_032_800,
          cycleStart: '2026-11-30T00:00:00.000Z',
          cycleEnd: '2026-12-01T00:00:00.000Z',
          observedAt: '2026-11-30T09:00:00.000Z',
          timezone: 'Asia/Shanghai',
        },
      }}
    />,
  );
  assert.match(html, /11,032,800 \/ 10,000,000 Token/);
  assert.match(html, /08:00:00（Asia\/Shanghai）/);
  assert.match(html, /href="#background-budget"/);

  const legacy = renderToStaticMarkup(
    <BackgroundBudgetNotice pause={{ reason: 'background_budget_exhausted' }} />,
  );
  assert.match(legacy, /后台预算已用尽/);
  assert.match(legacy, /href="#background-budget"/);
  assert.doesNotMatch(legacy, /Token/);
});

test('the paused notice shows the reset in UTC when the budget timezone is unsupported', () => {
  const html = renderToStaticMarkup(
    <BackgroundBudgetNotice
      pause={{
        reason: 'background_budget_exhausted',
        budget: {
          limit: 10_000_000,
          usedTokens: 11_032_800,
          cycleStart: '2026-11-30T00:00:00.000Z',
          cycleEnd: '2026-12-01T00:00:00.000Z',
          observedAt: '2026-11-30T09:00:00.000Z',
          timezone: 'not/a/zone',
        },
      }}
    />,
  );
  assert.match(html, /11,032,800 \/ 10,000,000 Token/);
  assert.match(html, /00:00:00（UTC）/);
  assert.match(html, /href="#background-budget"/);
});

test('the English notice formats a midnight reset as 00:00 in the budget timezone', () => {
  language = 'en';
  initializeLanguage();
  const html = renderToStaticMarkup(
    <BackgroundBudgetNotice
      pause={{
        reason: 'background_budget_exhausted',
        budget: {
          limit: 10_000_000,
          usedTokens: 11_032_800,
          cycleStart: '2026-11-30T00:00:00.000Z',
          cycleEnd: '2026-11-30T16:00:00.000Z',
          observedAt: '2026-11-30T09:00:00.000Z',
          timezone: 'Asia/Shanghai',
        },
      }}
    />,
  );
  assert.match(html, /11,032,800 of 10,000,000 tokens/);
  assert.match(html, /00:00:00 \(Asia\/Shanghai\)/);
});

test('a user pause notice links back to the switch in both languages', () => {
  const notice = () =>
    renderToStaticMarkup(
      <BackgroundBudgetNotice pause={{ reason: 'background_paused_by_user' }} />,
    );
  language = 'en';
  initializeLanguage();
  const english = notice();
  assert.match(english, /Automatic work is paused/);
  assert.match(english, /href="#background-budget"[^>]*>Resume</);
  assert.doesNotMatch(english, /budget used up|unavailable/);
  language = 'zh-CN';
  initializeLanguage();
  const chinese = notice();
  assert.match(chinese, /自动工作已暂停/);
  assert.match(chinese, />前往恢复</);
});
