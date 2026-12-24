import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openSqliteStorage } from '../../plugins/storage/sqlite/dist/index.js';
import {
  createConversationService,
  goalScheduleRuns,
} from '../../packages/conversations/dist/index.js';
import { createGoalWorkspace } from '../../packages/goals/dist/index.js';
import { createSchedulerService } from '../../packages/scheduler/dist/index.js';
import { createGoalToolService } from '../../packages/tools/dist/index.js';
import { createDesktopGoals } from '../../apps/runtime-service/dist/bootstrap/goals/desktop-goals.js';
import { goalScheduleEditor } from '../../apps/runtime-service/dist/bootstrap/schedules/goal-schedule-editor.js';
import { createGoalDefaultSchedules } from '../../apps/runtime-service/dist/bootstrap/goals/goal-default-schedules.js';
import {
  createDefaultSchedules,
  needsLegacyReviewExcerpts,
} from '../../apps/runtime-service/dist/bootstrap/schedules/default-schedules.js';
import { createScheduledConversationRouting } from '../../apps/runtime-service/dist/bootstrap/events/event-processing.js';

const context = {
  scope: { tenantId: 'goal-defaults', accountId: 'owner', agentId: 'pa' },
  principalId: 'owner',
  requestId: 'fixture',
  traceId: 'fixture',
};
const goalInput = {
  title: 'Track delivery',
  description: 'Review real progress without duplicating work',
  kind: 'outcome',
};

async function fixture(t, hooks = {}) {
  const root = await mkdtemp(join(tmpdir(), 'hh-goal-defaults-'));
  let storage, conversations, scheduler, defaults, workspace, desktopGoals, tools;
  let clock = Date.now();
  let call = 0;
  const deliveries = [];
  async function open() {
    storage = await openSqliteStorage({ dataRoot: root });
    conversations = createConversationService({
      storage,
      runtimeProfileId: 'test',
      authorizeDispatch: async () => {},
    });
    scheduler = createSchedulerService({
      storage,
      now: () => clock,
      ingest: async () => assert.fail('Goal defaults must never use Event/Decision delivery'),
      ...createScheduledConversationRouting(storage, {
        ...conversations,
        async enqueueBackground(ctx, input) {
          deliveries.push(structuredClone(input));
          return conversations.enqueueBackground(ctx, input);
        },
      }),
    });
    const schedulerPort = hooks.scheduler?.(scheduler) ?? scheduler;
    const storagePort = hooks.storage?.(storage) ?? storage;
    defaults = createGoalDefaultSchedules({
      displayLanguage: hooks.displayLanguage,
      storage: storagePort,
      scheduler: schedulerPort,
      conversations,
      goalsRoot: join(root, 'goals'),
      now: () => clock,
    });
    const goalHooks = {
      onGoalCreated: (ctx, goalId) => defaults.created(ctx, goalId),
      async onGoalChanged(ctx, goalId) {
        await defaults.changed(ctx, goalId);
        const goal = await storage.goals.get(ctx.scope, goalId);
        await scheduler.resume(ctx, { type: 'goal_session', id: goal.goalSessionId });
      },
    };
    workspace = createGoalWorkspace(storage, { root: join(root, 'goals') });
    desktopGoals = createDesktopGoals(storage, conversations, workspace, goalHooks);
    tools = createGoalToolService(storage, goalHooks);
  }
  async function close() {
    await defaults.close();
    await workspace.drain();
    await scheduler.close();
    await conversations.close();
    await storage.close();
  }
  await open();
  t.after(async () => {
    await close();
    await rm(root, { recursive: true, force: true });
  });
  return {
    root,
    deliveries,
    get workspace() {
      return workspace;
    },
    get storage() {
      return storage;
    },
    get scheduler() {
      return scheduler;
    },
    get conversations() {
      return conversations;
    },
    get defaults() {
      return defaults;
    },
    invoke: (name, input, ctx = context) =>
      tools.invoke(ctx, {
        name,
        input,
        runId: 'fixture',
        callId: `call-${++call}`,
      }),
    updateGoal: (input, ctx = context) => desktopGoals(ctx).updateGoal(input),
    async create() {
      const main = await conversations.main(context);
      return this.invoke('goals_create', { ...goalInput, homeConversationId: main.conversationId });
    },
    schedules: (goalId) => scheduler.list(context, { goalId, state: 'all', limit: 100 }),
    at: (value) => {
      clock = value;
    },
    async restart() {
      await close();
      await open();
      await defaults.resume(context);
    },
  };
}

test('retargeting a schedule rejects invalid destinations without losing the previous plan', async (t) => {
  const f = await fixture(t);
  const goal = (await f.create()).output;
  const [plan] = (await f.schedules(goal.goalId)).items;
  const move = (version, target) =>
    f.scheduler.update(context, plan.scheduleId, version, { target });

  const main = { type: 'main_session', id: goal.homeConversationId };
  const moved = await move(plan.version, main);
  assert.deepEqual(moved.target, main);

  // Passing the Goal ID instead of its session ID would cancel the plan on the next fire.
  const wrongTarget = { type: 'goal_session', id: goal.goalId };
  await assert.rejects(move(plan.version, wrongTarget), { code: 'conflict' });
  await assert.rejects(move(moved.version, wrongTarget), { code: 'invalid_request' });
  assert.deepEqual(await f.scheduler.get(context, plan.scheduleId), moved);

  const corrected = await move(moved.version, { type: 'goal_session', id: goal.goalSessionId });
  assert.deepEqual(corrected.target, plan.target);
});

async function mainReminder(t, state) {
  const f = await fixture(t);
  f.at(Date.parse('2026-11-01T00:00:00Z'));
  const goal = (await f.create()).output;
  const source = await f.conversations.goal(context, { goalId: goal.goalId, title: goal.title });
  const plan = await f.scheduler.create(context, {
    operationId: 'main-reminder',
    source: { conversationId: source.conversationId, goalId: goal.goalId },
    target: { type: 'main_session', id: goal.homeConversationId },
    rule: { kind: 'interval', seconds: 10 },
    timezone: 'UTC',
    instruction: 'Review delivery progress',
    missedFirePolicy: 'once',
  });
  const edit = await f.updateGoal({
    goalId: goal.goalId,
    expectedRevision: goal.revision,
    patch: { state },
  });
  assert.equal(edit.isError, false);
  assert.equal(edit.output.state, state);
  const target = { type: 'goal_session', id: goal.goalSessionId };
  return { f, plan, goal: edit.output, target };
}

for (const state of ['achieved', 'cancelled']) {
  test(`a reminder stays in Main when the requested goal is ${state}`, async (t) => {
    const { f, plan, target } = await mainReminder(t, state);
    // A null target restores the goal that originally scheduled the reminder.
    for (const destination of [target, null]) {
      await assert.rejects(
        f.scheduler.update(context, plan.scheduleId, plan.version, { target: destination }),
        { code: 'invalid_request' },
      );
    }
    assert.deepEqual(await f.scheduler.get(context, plan.scheduleId), plan);
    f.at(Date.parse(plan.nextFireAt));
    await f.scheduler.processDue(context);
    assert.deepEqual(
      f.deliveries.map((entry) => entry.conversationId),
      [plan.target.id],
    );
    const after = await f.scheduler.get(context, plan.scheduleId);
    assert.equal(after.state, 'active');
    assert.equal(after.lastFiredAt, plan.nextFireAt);
  });
}

test('a reminder moved to a paused goal waits for it to resume', async (t) => {
  const { f, plan, goal, target } = await mainReminder(t, 'paused');
  const moved = await f.scheduler.update(context, plan.scheduleId, plan.version, { target });
  f.at(Date.parse(moved.nextFireAt));
  await f.scheduler.processDue(context);
  assert.equal(f.deliveries.length, 0);
  const resumed = await f.updateGoal({
    goalId: goal.goalId,
    expectedRevision: goal.revision,
    patch: { state: 'active' },
  });
  assert.equal(resumed.isError, false);
  await f.scheduler.processDue(context);
  assert.deepEqual(
    f.deliveries.map((entry) => entry.expectedTarget),
    [{ purpose: 'goal', goalId: goal.goalId }],
  );
  assert.equal((await f.scheduler.get(context, plan.scheduleId)).state, 'active');
});

test('manual schedule edits use the original conversation and never dispatch work', async (t) => {
  const f = await fixture(t);
  const goal = (await f.create()).output;
  const [plan] = (await f.schedules(goal.goalId)).items;
  const notifications = [];
  const edit = goalScheduleEditor(
    f.storage,
    {
      ...f.conversations,
      async deliver(ctx, input) {
        notifications.push(input);
        return f.conversations.deliver(ctx, input);
      },
    },
    f.scheduler,
    f.workspace,
  );
  const save = (patch, expectedVersion = plan.version) =>
    edit(context, plan.scheduleId, { expectedVersion, patch });
  await assert.rejects(save({ timezone: 'Invalid/Zone' }), { code: 'invalid_request' });
  await assert.rejects(
    save({ instruction: 'Replaced', rule: { kind: 'cron', expression: 'not-a-cron' } }),
    { code: 'invalid_request' },
  );
  await assert.rejects(save({ target: null }), { code: 'invalid_request' });
  assert.equal((await save({ instruction: plan.instruction })).version, plan.version);
  assert.equal(notifications.length, 0);
  const rule = { kind: 'cron', expression: '10 11 * * 1-5' };
  const preview = { rule, timezone: 'Asia/Tokyo' };
  const projected = await edit(context, plan.scheduleId, {
    expectedVersion: plan.version,
    preview,
  });
  assert.equal(projected.upcoming.length, 3);
  assert.ok(projected.upcoming.every((value) => value.endsWith('T02:10:00.000Z')));
  assert.equal(notifications.length, 0);
  assert.deepEqual(await f.scheduler.get(context, plan.scheduleId), plan);
  await assert.rejects(
    edit(context, plan.scheduleId, {
      expectedVersion: plan.version,
      preview,
      patch: { state: 'paused' },
    }),
    { code: 'invalid_request' },
  );
  const saved = await save({
    ...preview,
    state: 'paused',
    instruction: 'Only check the release notes.',
  });
  assert.equal(saved.timezone, 'Asia/Tokyo');
  assert.equal(saved.version, plan.version + 1);
  for (const key of [
    'target',
    'sessionPolicy',
    'missedFirePolicy',
    'startWindowSeconds',
    'lastFiredAt',
  ])
    assert.deepEqual(saved[key], plan[key]);
  await assert.rejects(save({ state: 'active' }), { code: 'conflict' });
  assert.equal(notifications.length, 2);
  assert.equal(
    notifications.every((item) => item.wake === 'next' && item.trigger.kind === 'platform'),
    true,
  );
  assert.deepEqual(
    new Set(notifications.map((item) => item.conversationId)),
    new Set([goal.homeConversationId, plan.source.conversationId]),
  );
  const text = notifications[0].text;
  for (const expected of [
    plan.scheduleId,
    plan.rule.expression,
    rule.expression,
    saved.instruction,
  ])
    assert.ok(text.includes(expected));
  await f.restart();
  const reloaded = await f.scheduler.get(context, plan.scheduleId);
  assert.equal(reloaded.instruction, saved.instruction);
  assert.deepEqual(reloaded.rule, rule);
  assert.equal(reloaded.timezone, 'Asia/Tokyo');
  assert.equal(reloaded.state, 'paused');
  assert.equal(f.deliveries.length, 0);
});

test('restart and ordinary edits neither resurrect deleted plans nor overwrite user instructions', async (t) => {
  const f = await fixture(t);
  const goal = (await f.create()).output;
  const plans = (await f.schedules(goal.goalId)).items;
  await f.scheduler.delete(context, plans[0].scheduleId, plans[0].version);
  const custom = await f.scheduler.update(context, plans[1].scheduleId, plans[1].version, {
    instruction: 'Only review the user-selected source',
    rule: { kind: 'cron', expression: '0 20 * * *' },
    timezone: 'Pacific/Honolulu',
  });
  await f.restart();
  await f.invoke('goals_edit', {
    goalId: goal.goalId,
    expectedRevision: goal.revision,
    patch: { title: 'Changed title' },
  });
  await f.defaults.created(context, goal.goalId);
  assert.equal((await f.schedules(goal.goalId)).items.length, 2);
  assert.deepEqual(await f.scheduler.get(context, custom.scheduleId), custom);
});

test('built-in schedules follow the display language and preserve the live schedule and user edits', async (t) => {
  let locale = 'zh-CN';
  const f = await fixture(t, { displayLanguage: () => locale });
  const initialize = createDefaultSchedules({
    storage: f.storage,
    scheduler: f.scheduler,
    conversations: f.conversations,
  });
  await initialize(context, false, true, locale);
  const goal = (await f.create()).output;
  const goalPlans = (await f.schedules(goal.goalId)).items;
  const checkin = goalPlans.find((plan) => plan.instruction.startsWith('【Goal 事件与待办巡检】'));
  const review = goalPlans.find((plan) => plan.instruction.startsWith('【Goal 每日复盘】'));
  assert.ok(checkin && review);
  const all = (await f.scheduler.list(context, { state: 'all', limit: 100 })).items;
  const chat = all.find((plan) => plan.instruction.startsWith('【每日沟通复盘】'));
  const quality = all.find(
    (plan) => !plan.source.goalId && plan.instruction.startsWith('【Goal 与待办质量巡查】'),
  );
  const edited = await f.scheduler.update(context, review.scheduleId, review.version, {
    instruction: '保留我自己的复盘说明',
    timezone: 'Pacific/Honolulu',
  });
  const moved = await f.scheduler.update(context, chat.scheduleId, chat.version, {
    rule: { kind: 'cron', expression: '0 15 * * *' },
    state: 'paused',
  });
  locale = 'en';
  await initialize(context, false, true, locale);
  await f.defaults.resume(context);
  const live = (plan) => f.scheduler.get(context, plan.scheduleId);
  const localized = await live(chat);
  assert.equal(localized.instruction.split('\n')[0], 'Daily chat review');
  assert.match(localized.instruction, /hh-goal\/playbooks\/main-style-review\.md/);
  assert.equal(localized.state, moved.state);
  assert.deepEqual(localized.rule, moved.rule);
  assert.match((await live(quality)).instruction, /^Goal and task check[\s\S]*Main conversation/);
  assert.match((await live(checkin)).instruction, /^Goal check-in[\s\S]*Workspace:/);
  assert.deepEqual(await live(review), edited);
  assert.equal(
    await needsLegacyReviewExcerpts(
      f.storage,
      context,
      chat.scheduleId,
      localized.instruction,
      chat.source.conversationId,
    ),
    false,
  );
  // A restart and a trip back to the original locale keep the same IDs and user overrides.
  await initialize(context, false, true, locale);
  assert.equal((await live(chat)).version, localized.version);
  locale = 'zh-CN';
  await initialize(context, false, true, locale);
  await f.defaults.resume(context);
  assert.equal((await live(chat)).instruction, chat.instruction);
  assert.equal((await live(checkin)).instruction, checkin.instruction);
  assert.deepEqual(await live(review), edited);
});

test('goal schedule history is scoped, immutable, paged by trigger and excludes unrelated turns', async (t) => {
  const f = await fixture(t);
  const goal = (await f.create()).output;
  const [first, second] = (await f.schedules(goal.goalId)).items;
  const routing = createScheduledConversationRouting(f.storage, f.conversations);
  const fire = async (plan, i) => {
    const plannedAt = new Date(Date.UTC(2026, 3, 1, i)).toISOString();
    const requestId = 'schedule:' + plan.scheduleId + ':' + plannedAt;
    await routing.dispatch(context, {
      ...plan,
      requestId,
      plannedAt,
      scheduleVersion: plan.version,
      instruction: 'Check ' + i,
    });
  };
  for (let i = 0; i < 12; i++) await fire(first, i);
  await fire(second, 16);
  const conversationId = first.source.conversationId;
  await f.conversations.enqueueBackground(context, {
    conversationId,
    clientMessageId: 'other',
    text: 'Other',
    trigger: { kind: 'platform', sourceId: 'other', summary: 'Other' },
    policy: { sessionPolicy: 'reuse' },
  });
  // Supply a recorded failed execution without dispatching a native executor.
  await f.storage.transaction(context, async (tx) => {
    const [row] = await tx.conversationRows({
      kind: 'work',
      conversationId,
      clientMessageId: 'schedule:' + first.scheduleId + ':2026-04-01T11:00:00.000Z',
    });
    const runId = 'example-failure';
    const run = {
      conversationId,
      runId,
      sessionId: 'example',
      trigger: row.value.trigger,
      status: 'failed',
      failureReason: 'model_rate_limited',
      messages: [],
      startedAt: '2026-04-01T11:00:02.000Z',
      endedAt: '2026-04-01T11:01:02.000Z',
    };
    await tx.put('conversation-run-details', {
      id: runId,
      expectedRevision: null,
      value: { run, events: [] },
    });
    await tx.put('conversation-work', {
      id: row.id,
      expectedRevision: row.revision,
      value: {
        ...row.value,
        phase: 'settled',
        view: { ...row.value.view, state: 'failed', runId },
      },
    });
  });
  const page = await goalScheduleRuns(f.storage, context, first);
  assert.equal(page.items[0].failureReason, 'model_rate_limited');
  assert.equal(page.items[0].state, 'failed');
  assert.equal(page.items[0].endedAt, '2026-04-01T11:01:02.000Z');
  assert.equal(page.items.length, 10);
  assert.equal(page.items[0].conversationId, conversationId);
  assert.match(page.items[0].input, /Check 11$/);
  assert.equal(
    page.items.some((item) => item.state === 'succeeded'),
    false,
  );
  assert.ok(page.nextCursor);
  await assert.rejects(goalScheduleRuns(f.storage, context, second, page.nextCursor), {
    code: 'invalid_request',
  });
  await assert.rejects(goalScheduleRuns(f.storage, { ...context, principalId: 'other' }, first), {
    code: 'not_found',
  });
  await f.restart();
  const older = await goalScheduleRuns(f.storage, context, first, page.nextCursor);
  assert.equal(older.items.length, 2);
  assert.match(older.items[1].input, /Check 0$/);
  assert.equal(older.nextCursor, undefined);
  assert.equal((await goalScheduleRuns(f.storage, context, second)).items.length, 1);
});

test('timezone edits re-render only intact check-in templates', async (t) => {
  const f = await fixture(t, { displayLanguage: () => 'zh-CN' });
  const goal = (await f.create()).output;
  const plan = (await f.schedules(goal.goalId)).items.find((p) =>
    p.instruction.startsWith('【Goal 事件与待办巡检】'),
  );
  const edit = goalScheduleEditor(f.storage, f.conversations, f.scheduler, f.workspace);
  const update = (p, patch) => edit(context, p.scheduleId, { expectedVersion: p.version, patch });
  const moved = await update(plan, { timezone: 'Pacific/Honolulu' });
  assert.match(moved.instruction, /按计划时区 Pacific\/Honolulu/);
  assert.equal(moved.instruction.replace('Pacific/Honolulu', plan.timezone), plan.instruction);
  const custom = await update(moved, {
    instruction: moved.instruction + '\nOnly report new issues.',
  });
  assert.equal((await update(custom, { timezone: 'UTC' })).instruction, custom.instruction);
});

test('Main-created schedules use their goal target for display, notification and run history', async (t) => {
  const f = await fixture(t);
  const goal = (await f.create()).output;
  const target = await f.conversations.goal(context, { goalId: goal.goalId, title: goal.title });
  const plan = await f.scheduler.create(context, {
    operationId: 'retarget',
    source: { conversationId: goal.homeConversationId },
    rule: { kind: 'interval', seconds: 60 },
    timezone: 'UTC',
    instruction: 'Review delivery progress',
    missedFirePolicy: 'once',
  });
  const notices = [];
  const edit = goalScheduleEditor(
    f.storage,
    {
      ...f.conversations,
      async deliver(ctx, input) {
        notices.push(input.conversationId);
        return f.conversations.deliver(ctx, input);
      },
    },
    f.scheduler,
    f.workspace,
  );
  const save = (p) =>
    edit(context, p.scheduleId, {
      expectedVersion: p.version,
      patch: { instruction: 'Read the notes.' },
    });
  await assert.rejects(save(plan), { code: 'not_found' });
  await assert.rejects(
    goalScheduleRuns(f.storage, context, { ...plan, target: { type: 'decision' } }),
    { code: 'not_found' },
  );
  const moved = await f.scheduler.update(context, plan.scheduleId, plan.version, {
    target: { type: 'goal_session', id: goal.goalSessionId },
  });
  const saved = await save(moved);
  assert.deepEqual(notices.sort(), [goal.homeConversationId, target.conversationId].sort());
  const list = await f.scheduler.list(context, {
    goalId: goal.goalId,
    state: 'all',
    limit: 100,
    groupForDisplay: true,
  });
  assert.ok(list.items.some((p) => p.scheduleId === plan.scheduleId));
  const tools = await f.schedules(goal.goalId);
  assert.deepEqual(
    tools.items.map((p) => p.scheduleId).sort(),
    list.items.map((p) => p.scheduleId).sort(),
  );
  const plannedAt = new Date().toISOString();
  await createScheduledConversationRouting(f.storage, f.conversations).dispatch(context, {
    ...saved,
    requestId: 'schedule:' + saved.scheduleId + ':' + plannedAt,
    plannedAt,
    scheduleVersion: saved.version,
  });
  const page = await goalScheduleRuns(f.storage, context, saved);
  assert.equal(page.items[0]?.conversationId, target.conversationId);
});

test('goal edits preserve delivery order, reject oversized titles and close writes after cancellation', async (t) => {
  const f = await fixture(t);
  const goal = (await f.create()).output;
  const existing = await f.conversations.goal(context, { goalId: goal.goalId, title: goal.title });
  const title = 'X'.repeat(121);
  const input = { goalId: goal.goalId, expectedRevision: goal.revision };
  assert.equal((await f.updateGoal({ ...input, patch: { title } })).output.error, 'invalid_input');
  assert.equal(
    (await f.conversations.goal(context, { goalId: goal.goalId, title })).conversationId,
    existing.conversationId,
  );
  const gate = Promise.withResolvers();
  const entered = Promise.withResolvers();
  const notices = [];
  const desktop = createDesktopGoals(
    f.storage,
    {
      ...f.conversations,
      async deliver(ctx, msg) {
        if (msg.conversationId === existing.conversationId) notices.push(msg.text);
        return f.conversations.deliver(ctx, msg);
      },
    },
    f.workspace,
    {
      async onGoalChanged() {
        entered.resolve();
        await gate.promise;
      },
    },
  );
  const first = desktop(context).updateGoal({ ...input, patch: { title: 'B'.repeat(120) } });
  await entered.promise;
  const next = desktop(context).updateGoal({
    ...input,
    expectedRevision: goal.revision + 1,
    patch: { title: 'Changed again' },
  });
  await new Promise((resolve) => setImmediate(resolve));
  gate.resolve();
  const [a, b] = await Promise.all([first, next]);
  assert.equal(a.isError || b.isError, false);
  assert.equal(notices.length, 2);
  assert.match(notices[0], /B{120}/);
  assert.match(notices[1], /Changed again/);
  const cancelled = (
    await f.updateGoal({
      ...input,
      expectedRevision: b.output.revision,
      patch: { state: 'cancelled' },
    })
  ).output;
  assert.equal(cancelled.state, 'cancelled');
  assert.equal(
    (
      await f.updateGoal({
        ...input,
        expectedRevision: cancelled.revision,
        patch: { description: 'Updated' },
      })
    ).isError,
    true,
  );
  const task = await desktop(context).editTask(
    'create',
    { goalId: goal.goalId },
    { title: 'New task', worker: 'human', description: 'Read notes', checkAt: null, dueAt: null },
  );
  assert.equal(task.output.error, 'conflict');
});
