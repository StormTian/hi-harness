import { scheduleForm, scheduleRule } from './schedule-form.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  defaultScheduleLabel,
  runInstruction,
  scheduleRunDuration,
  scheduleDisplayState,
} from './schedule-status.js';

test('a completed one-time reminder needs a receipt for that occurrence', () => {
  const once = {
    state: 'completed',
    rule: { kind: 'once', at: '2026-12-08T10:00:00+08:00' },
    lastFiredAt: null,
  } as const;
  assert.equal(scheduleDisplayState(once), 'missed');
  assert.equal(scheduleDisplayState({ ...once, lastFiredAt: '2026-12-07T02:00:00Z' }), 'missed');
  assert.equal(scheduleDisplayState({ ...once, lastFiredAt: '2026-12-08T02:00:00Z' }), 'completed');
  for (const state of ['active', 'paused', 'cancelled'] as const)
    assert.equal(scheduleDisplayState({ ...once, state }), state);
});

test('editing only instructions leaves custom times and original seconds intact', () => {
  const custom = {
    rule: { kind: 'cron', expression: '30 11,19 * * *' },
    timezone: 'Asia/Shanghai',
    nextFireAt: null,
  } as const;
  assert.equal(scheduleForm(custom).frequency, 'daily');
  assert.deepEqual(scheduleForm(custom).times, ['11:30', '19:30']);
  const advanced = { ...custom, rule: { kind: 'cron', expression: '0 9 * * 1#1' } } as const;
  assert.equal(scheduleForm(advanced).frequency, 'custom');
  assert.deepEqual(scheduleRule(advanced, scheduleForm(advanced)), advanced.rule);
  const formForDaily = scheduleForm(custom);
  const mixed = scheduleRule(custom, { ...formForDaily, times: ['11:30', '18:15'] })!;
  assert.deepEqual(mixed, {
    kind: 'cron',
    expression: '30 11 * * *',
    additionalExpressions: ['15 18 * * *'],
  });
  assert.deepEqual(scheduleForm({ ...custom, rule: mixed }).times, ['11:30', '18:15']);
  assert.equal(scheduleRule(custom, { ...formForDaily, times: ['11:30', '11:30'] }), undefined);
  assert.deepEqual(
    scheduleRule(custom, { ...formForDaily, frequency: 'monthly', dates: [1, 15, 31] }),
    { kind: 'cron', expression: '30 11,19 1,15,31 * *' },
  );
  assert.deepEqual(
    scheduleRule(custom, { ...formForDaily, frequency: 'weekly', days: [1, 4, 0] }),
    { kind: 'cron', expression: '30 11,19 * * 1,4,0' },
  );
  assert.equal(scheduleRule(custom, { ...formForDaily, frequency: 'weekly', days: [] }), undefined);
  assert.deepEqual(scheduleRule(custom, scheduleForm(custom)), custom.rule);
  const once = { ...custom, rule: { kind: 'once', at: '2035-05-09T20:59:32.000Z' } } as const;
  const form = scheduleForm(once);
  assert.equal(form.date, '2035-05-10');
  assert.equal(form.times[0], '04:59');
  assert.deepEqual(scheduleRule(once, form), once.rule);
  assert.deepEqual(scheduleRule(once, { ...form, times: ['12:35'] }), {
    kind: 'once',
    at: '2035-05-10T12:35:00+08:00',
  });
});

test('weekday and interval edits preserve the local time and reject empty intervals', () => {
  const plan = {
    rule: { kind: 'cron', expression: '5 8 * * 1-5' },
    timezone: 'Asia/Shanghai',
    nextFireAt: null,
  } as const;
  const form = scheduleForm(plan);
  assert.equal(form.frequency, 'weekdays');
  assert.equal(form.times[0], '08:05');
  assert.deepEqual(scheduleRule(plan, { ...form, frequency: 'weekly', days: [3] }), {
    kind: 'cron',
    expression: '5 8 * * 3',
  });
  assert.equal(scheduleRule(plan, { ...form, frequency: 'interval', amount: '' }), undefined);
});

test('only recognized default schedule templates get a display label', () => {
  const body = '\n<default-scheduler-task>\nReview the work.\n</default-scheduler-task>';
  assert.equal(defaultScheduleLabel('Goal check-in' + body), 'settings.schedules.checkEvents');
  assert.equal(defaultScheduleLabel('【Goal 每日复盘】' + body), 'settings.schedules.dailyReview');
  assert.equal(
    defaultScheduleLabel('Goal and task check' + body),
    'settings.schedules.checkQuality',
  );
  assert.equal(defaultScheduleLabel('Goal check-in\nRead my notes.'), undefined);
  assert.equal(defaultScheduleLabel('My own reminder' + body), undefined);
});

test('monthly selections, a daylight-saving gap and a custom rule survive switching frequencies', () => {
  const plan = {
    rule: { kind: 'cron', expression: '0 9 1,15,31 * *' },
    timezone: 'America/New_York',
    nextFireAt: null,
  } as const;
  const original = scheduleForm(plan);
  assert.equal(original.frequency, 'monthly');
  assert.deepEqual(original.dates, [1, 15, 31]);
  assert.deepEqual(scheduleRule(plan, original), plan.rule);
  assert.equal(
    scheduleRule(plan, { ...original, frequency: 'once', date: '2035-03-11', times: ['02:30'] }),
    undefined,
  );
  assert.deepEqual(
    scheduleRule(plan, { ...original, frequency: 'interval', amount: '2', unit: 3600 }),
    { kind: 'interval', seconds: 7200 },
  );
  assert.equal(
    scheduleRule(plan, { ...original, frequency: 'interval', amount: '0.5', unit: 3600 }),
    undefined,
  );
  assert.equal(scheduleRule(plan, { ...original, frequency: 'monthly', dates: [] }), undefined);
});

test('execution previews remove only the matching platform trigger', () => {
  const time = '2026-12-23T12:00:00.000Z';
  const input = `计划触发时刻：${time}\n\nReview the week`;
  assert.equal(runInstruction(input, time), 'Review the week');
  assert.equal(runInstruction(input, '2026-12-20T12:00:00.000Z'), input);
  assert.equal(runInstruction('Review the week', time), 'Review the week');
});

test('execution durations show meaningful units and retain fractional seconds', () => {
  assert.equal(scheduleRunDuration(7557000, 'zh-CN'), '2小时 5分钟 57秒');
  assert.equal(scheduleRunDuration(59999, 'en'), '1m');
  assert.equal(scheduleRunDuration(710, 'en'), '0.7s');
  assert.equal(scheduleRunDuration(0, 'en'), '0s');
  assert.equal(scheduleRunDuration(-1, 'en'), undefined);
  assert.equal(scheduleRunDuration(NaN, 'en'), undefined);
});
