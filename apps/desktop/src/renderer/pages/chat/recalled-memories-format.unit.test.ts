import assert from 'node:assert/strict';
import test from 'node:test';
import { initializeLanguage } from '../../i18n/locale.js';
import {
  recalledMemoryAge,
  recalledMemorySourceLabel,
  recalledMemoryTriggerLabel,
} from './recalled-memories-format.js';

function withLanguage(locale: 'zh-CN' | 'en', run: () => void) {
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const previousDocument = Object.getOwnPropertyDescriptor(globalThis, 'document');
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: {
      navigator: { language: locale },
      __hhDesktopLanguage: locale,
      localStorage: { getItem: () => null },
    },
  });
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    value: { documentElement: { lang: '' } },
  });
  try {
    initializeLanguage();
    run();
  } finally {
    if (previousWindow) Object.defineProperty(globalThis, 'window', previousWindow);
    else delete (globalThis as { window?: unknown }).window;
    if (previousDocument) Object.defineProperty(globalThis, 'document', previousDocument);
    else delete (globalThis as { document?: unknown }).document;
  }
}

test('recalled memory trigger, source, and age labels localize in Chinese and English', () => {
  const now = '2026-12-11T10:00:00Z';
  withLanguage('zh-CN', () => {
    assert.equal(recalledMemoryTriggerLabel(1), '本轮记忆 · 1 条');
    assert.equal(recalledMemoryTriggerLabel(3), '本轮记忆 · 3 条');
    assert.equal(recalledMemorySourceLabel('local'), '本地记忆');
    assert.equal(recalledMemorySourceLabel('pa'), '本地记忆');
    assert.equal(recalledMemorySourceLabel('remote'), '远端记忆');
    assert.equal(recalledMemorySourceLabel('feishu'), 'feishu');
    assert.equal(recalledMemoryAge('2026-12-11', now), '今天');
    assert.equal(recalledMemoryAge('2026-12-10', now), '昨天');
    assert.equal(recalledMemoryAge('2026-12-08', now), '3 天前');
    assert.equal(recalledMemoryAge('2026-12-04', now), '约 1 周前');
    assert.equal(recalledMemoryAge('2026-11-27', now), '约 2 周前');
    assert.equal(recalledMemoryAge('2026-11-01', now), '约 1 个月前');
    assert.equal(recalledMemoryAge('2026-09-01', now), '约 3 个月前');
    assert.equal(recalledMemoryAge('2025-10-01', now), '1 年多前');
    assert.equal(recalledMemoryAge('2024-01-01', now), '2 年多前');
    assert.equal(recalledMemoryAge(undefined, now), '');
  });

  withLanguage('en', () => {
    assert.equal(recalledMemoryTriggerLabel(1), '1 memory in context');
    assert.equal(recalledMemoryTriggerLabel(2), '2 memories in context');
    assert.equal(recalledMemorySourceLabel('local'), 'Local memory');
    assert.equal(recalledMemorySourceLabel('remote'), 'Remote memory');
    assert.equal(recalledMemorySourceLabel('custom-plugin'), 'custom-plugin');
    assert.equal(recalledMemoryAge('2026-12-11', now), 'Today');
    assert.equal(recalledMemoryAge('2026-12-10', now), 'Yesterday');
    assert.equal(recalledMemoryAge('2026-12-08', now), '3 days ago');
    assert.equal(recalledMemoryAge('2026-12-04', now), '~1 week ago');
    assert.equal(recalledMemoryAge('2026-11-27', now), '~2 weeks ago');
    assert.equal(recalledMemoryAge('2026-11-01', now), '~1 month ago');
    assert.equal(recalledMemoryAge('2026-09-01', now), '~3 months ago');
    assert.equal(recalledMemoryAge('2025-10-01', now), '1+ year ago');
    assert.equal(recalledMemoryAge('2024-01-01', now), '2+ years ago');
  });
});
