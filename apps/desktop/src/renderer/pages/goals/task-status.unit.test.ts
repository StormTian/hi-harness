import { itemSections } from './task-status.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { taskTimeChanges, taskTimeParts, taskUrgency } from './task-time.js';
import { initializeLanguage } from '../../i18n/locale.js';
import { assigneeLabel, matchesTaskFilter, taskProgressPreview } from './task-status.js';

test('needs-me includes unfinished human work and agent tasks waiting for a decision', () => {
  const tasks = [
    { id: 'decide', worker: 'agent', state: 'awaiting_confirmation' },
    { id: 'delegate', worker: 'agent', state: 'in_progress' },
    { id: 'mine', worker: 'human', state: 'open' },
    { id: 'history', worker: 'human', state: 'done' },
    { id: 'review', worker: 'human', state: 'awaiting_confirmation' },
  ] as const;
  const totals = tasks.map((task) => ({ ...task, count: 1 }));
  assert.deepEqual(itemSections('needs_me', totals), [
    { state: 'awaiting_confirmation', count: 2 },
    { state: 'open', count: 1 },
  ]);
  assert.deepEqual(
    itemSections('agent', totals).map((row) => row.count),
    [1, 0, 1, 0, 0],
  );
  assert.deepEqual(
    itemSections('all', totals).map((row) => row.count),
    [2, 1, 1, 1, 0],
  );
  assert.deepEqual(
    itemSections('needs_me', [{ worker: 'human', state: 'in_progress', count: 3 }]).map(
      (row) => row.count,
    ),
    [0, 0, 3],
  );
  assert.deepEqual(
    tasks.filter((task) => matchesTaskFilter(task, 'needs_me')).map((task) => task.id),
    ['decide', 'mine', 'review'],
  );
});

test('the assignee label names the configured assistant instead of a fixed product name', () => {
  const nativeWindow = {
    navigator: { language: 'zh-CN' },
    __hhDesktopLanguage: 'zh-CN' as unknown,
    webkit: { messageHandlers: { hh: { postMessage: async () => null } } },
  };
  const documentElement = { lang: '' };
  Object.defineProperty(globalThis, 'window', { configurable: true, value: nativeWindow });
  Object.defineProperty(globalThis, 'document', { configurable: true, value: { documentElement } });
  try {
    initializeLanguage();
    assert.equal(assigneeLabel('agent', '小嗨'), '小嗨负责');
    assert.equal(assigneeLabel('human', '小嗨'), '我负责');
    nativeWindow.__hhDesktopLanguage = 'en';
    initializeLanguage();
    assert.equal(assigneeLabel('agent', 'hi bot'), 'Assigned to hi bot');
    assert.equal(assigneeLabel('human', 'hi bot'), 'Assigned to me');
  } finally {
    Reflect.deleteProperty(globalThis, 'window');
    Reflect.deleteProperty(globalThis, 'document');
  }
});

test('the progress preview reflects the current assistant task description', () => {
  const task = {
    worker: 'agent',
    state: 'in_progress',
    description: 'Awaiting the original for QY-18.\nTeam size: two.',
  } as const;
  assert.equal(taskProgressPreview(task), 'Awaiting the original for QY-18.');
  assert.equal(taskProgressPreview({ ...task, description: 'Verified QY-18.' }), 'Verified QY-18.');
  assert.equal(taskProgressPreview({ ...task, state: 'done' }), '');
  assert.equal(taskProgressPreview({ ...task, worker: 'human' }), '');
});

test('completed and closed tasks hide past and upcoming time cues', () => {
  const now = new Date(2026, 4, 10, 12).getTime();
  const past = new Date(now - 3_600_000).toISOString();
  const future = new Date(now + 86_400_000).toISOString();
  for (const state of ['done', 'closed'] as const) {
    for (const times of [
      { checkAt: past, dueAt: null },
      { checkAt: null, dueAt: past },
      { checkAt: null, dueAt: future },
    ]) {
      const task = { state, ...times };
      assert.equal(taskUrgency(task, now).label, '');
    }
  }
});

test('active tasks distinguish upcoming reminders from warnings and overdue deadlines', () => {
  const now = new Date(2026, 4, 10, 12).getTime();
  const at = (hours: number) => new Date(now + hours * 3_600_000).toISOString();
  const task = { state: 'open', checkAt: null, dueAt: null } as const;
  assert.equal(taskUrgency(task, now).label, '');
  const soon = taskUrgency({ ...task, checkAt: at(72) }, now);
  assert.ok(soon.label);
  assert.equal(soon.tone, 'blue');
  assert.equal(taskUrgency({ ...task, dueAt: at(73) }, now).tone, 'muted');
  assert.equal(taskUrgency({ ...task, dueAt: at(1) }, now).tone, 'orange');
  assert.equal(taskUrgency({ ...task, checkAt: at(-1) }, now).tone, 'orange');
  assert.equal(taskUrgency({ ...task, dueAt: at(-1) }, now).tone, 'red');
});

test('editing task fields preserves precise instants and only clears a time explicitly', () => {
  const original = { dueAt: '2026-10-25T01:30:57.404Z', checkAt: '2026-10-24T11:02:31.255Z' };
  const fields = { dueAt: taskTimeParts(original.dueAt), checkAt: taskTimeParts(original.checkAt) };
  assert.deepEqual(taskTimeChanges(original, fields), {});
  const next = { date: '2027-02-14', time: '13:11' };
  assert.deepEqual(taskTimeChanges(original, { ...fields, dueAt: next }), {
    dueAt: { ...next, timezone: Intl.DateTimeFormat().resolvedOptions().timeZone },
  });
  assert.deepEqual(taskTimeChanges(original, { ...fields, checkAt: { date: '', time: '12:00' } }), {
    checkAt: null,
  });
});
