import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openSqliteStorage } from '../../plugins/storage/sqlite/dist/index.js';
import { createEventService } from '../../packages/events/dist/index.js';
import { createSchedulerService, previewSchedule } from '../../packages/scheduler/dist/index.js';

const context = {
  scope: { tenantId: 'scheduler', accountId: 'owner', agentId: 'default' },
  principalId: 'owner',
  requestId: 'test',
  traceId: 'test',
};
const source = { conversationId: 'main' };
const fields = {
  source,
  timezone: 'UTC',
  instruction: 'Original instruction',
  missedFirePolicy: 'once',
  rule: { kind: 'interval', seconds: 10 },
};
async function fixture(t, extra = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'hh-scheduler-delivery-'));
  const storage = await openSqliteStorage({ dataRoot: directory });
  const events = createEventService({ storage });
  const deliveries = [];
  const reads = { timing: 0, full: 0, list: 0 };
  let now = Date.parse('2026-11-01T00:00:00Z');
  const counted = {
    accountTransaction: storage.accountTransaction,
    transaction: (ctx, operation) =>
      storage.transaction(ctx, (tx) =>
        operation({
          ...tx,
          get: (...args) => {
            if (args[0] === 'schedules') reads.full++;
            return tx.get(...args);
          },
          list: (...args) => {
            if (args[0] === 'schedules') reads.list++;
            return tx.list(...args);
          },
          listScheduleTiming: (...args) => {
            reads.timing++;
            return tx.listScheduleTiming(...args);
          },
        }),
      ),
  };
  const instances = [];
  function make(overrides = {}) {
    const service = createSchedulerService({
      storage: counted,
      ingest: events.ingest,
      hasEventRequest: events.hasRequest,
      now: () => now,
      resolveSourceTarget: async (_ctx, origin) =>
        origin.goalId
          ? { type: 'goal_session', id: `session:${origin.goalId}` }
          : { type: 'main_session', id: origin.conversationId },
      dispatch: async (_ctx, delivery) => {
        deliveries.push(delivery);
        return 'accepted';
      },
      ...extra,
      ...overrides,
    });
    instances.push(service);
    return service;
  }
  t.after(async () => {
    for (const instance of instances) await instance.close();
    await storage.close();
    await rm(directory, { recursive: true, force: true });
  });
  const scheduler = make();
  return {
    storage,
    scheduler,
    events,
    deliveries,
    reads,
    make,
    now: () => now,
    advance: (ms) => {
      now += ms;
    },
  };
}

test('an edit made during target validation wins over the stale retarget', async (t) => {
  const f = await fixture(t, {
    async validateTarget() {
      await f.scheduler.update(context, plan.scheduleId, plan.version, {
        instruction: 'Newer instruction',
      });
    },
  });
  const plan = await f.scheduler.create(context, { ...fields, operationId: 'retarget' });
  await assert.rejects(
    f.scheduler.update(context, plan.scheduleId, plan.version, {
      target: { type: 'goal_session', id: 'goal-session' },
    }),
    { code: 'conflict' },
  );
  f.advance(10_000);
  await f.scheduler.processDue(context);
  assert.equal(f.deliveries[0].instruction, 'Newer instruction');
  assert.deepEqual(f.deliveries[0].target, plan.target);
});

test('unknown delivery freezes target, policy, version and body across edit and restart', async (t) => {
  const attempts = [];
  const f = await fixture(t, {
    dispatch: async (_ctx, delivery) => {
      attempts.push(delivery);
      throw Error('lost receipt');
    },
  });
  const plan = await f.scheduler.create(context, {
    ...fields,
    operationId: 'unknown',
    sessionPolicy: 'fresh',
    rule: { kind: 'once', at: new Date(f.now() + 1000).toISOString() },
  });
  f.advance(1000);
  await assert.rejects(f.scheduler.processDue(context), /lost receipt/);
  const edited = await f.scheduler.update(context, plan.scheduleId, plan.version, {
    instruction: 'Replacement',
    target: { type: 'main_session', id: 'elsewhere' },
    sessionPolicy: 'reuse',
  });
  assert.equal('pending' in edited, false);
  await f.scheduler.close();
  const restarted = f.make({
    dispatch: async (_ctx, delivery) => {
      attempts.push(delivery);
      return 'accepted';
    },
  });
  f.advance(1000);
  await restarted.processDue(context);
  assert.deepEqual(attempts[1], attempts[0]);
  assert.equal((await restarted.get(context, plan.scheduleId)).state, 'completed');
  assert.equal((await restarted.get(context, plan.scheduleId)).instruction, 'Replacement');
});

for (const edit of ['target', 'time', 'none']) {
  test(`cancelled retry affects only the frozen schedule version (edit: ${edit})`, async (t) => {
    const attempts = [];
    const f = await fixture(t, {
      dispatch: async (_ctx, delivery) => {
        attempts.push(delivery);
        if (attempts.length === 1) throw Error('lost receipt');
        return delivery.target.type === 'goal_session' ? 'cancelled' : 'accepted';
      },
    });
    const plan = await f.scheduler.create(context, {
      ...fields,
      operationId: 'retry',
      target: { type: 'goal_session', id: 'old' },
    });
    const id = plan.scheduleId;
    f.advance(10_000);
    await assert.rejects(f.scheduler.processDue(context), /lost receipt/);
    if (edit !== 'none') {
      await f.scheduler.update(
        context,
        id,
        plan.version,
        edit === 'target'
          ? { target: { type: 'main_session', id: 'main' } }
          : { rule: { kind: 'interval', seconds: 20 } },
      );
    }
    f.advance(1000);
    await f.scheduler.processDue(context);
    assert.equal(attempts.length, 2);
    assert.deepEqual(attempts[1], attempts[0]);
    const current = await f.scheduler.get(context, id);
    assert.equal(current.lastFiredAt, null);
    if (edit === 'none') {
      assert.equal(current.state, 'cancelled');
      assert.equal(current.nextFireAt, null);
      return;
    }
    assert.equal(current.state, 'active');
    const untilNext = edit === 'target' ? 9000 : 19_000;
    assert.equal(current.nextFireAt, new Date(f.now() + untilNext).toISOString());
    f.advance(untilNext);
    await f.scheduler.processDue(context);
    assert.equal(attempts.length, 3);
    assert.notEqual(attempts[2].requestId, attempts[0].requestId);
    assert.equal(attempts[2].scheduleVersion, plan.version + 1);
    assert.deepEqual(attempts[2].target, current.target);
    const next = await f.scheduler.get(context, id);
    assert.equal(next.state, edit === 'target' ? 'active' : 'cancelled');
  });
}

async function pendingOneTime(t) {
  const attempts = [];
  const f = await fixture(t, {
    dispatch: async (_ctx, delivery) => {
      attempts.push(delivery);
      if (attempts.length === 1) throw Error('lost receipt');
      return attempts.length === 2 ? 'cancelled' : 'accepted';
    },
  });
  const plan = await f.scheduler.create(context, {
    ...fields,
    operationId: 'once',
    rule: { kind: 'once', at: new Date(f.now() + 10_000).toISOString() },
    target: { type: 'goal_session', id: 'old' },
  });
  f.advance(10_000);
  await assert.rejects(f.scheduler.processDue(context), /lost receipt/);
  return { ...f, plan, attempts };
}

test('cancelled retry leaves an edited one-time schedule cancelled, not completed', async (t) => {
  const f = await pendingOneTime(t);
  const { plan, attempts } = f;
  await f.scheduler.update(context, plan.scheduleId, plan.version, {
    target: { type: 'main_session', id: 'main' },
  });
  f.advance(1000);
  await f.scheduler.processDue(context);
  const current = await f.scheduler.get(context, plan.scheduleId);
  assert.equal(attempts.length, 2);
  assert.equal(current.state, 'cancelled');
  assert.equal(current.nextFireAt, null);
  assert.equal(current.lastFiredAt, null);
});

for (const patch of [{ state: 'paused' }, { state: 'paused', timezone: 'UTC' }]) {
  test(`cancelled retry keeps a one-time schedule paused and editable (${Object.keys(patch)})`, async (t) => {
    const { scheduler, plan, attempts, advance, now } = await pendingOneTime(t);
    const id = plan.scheduleId;
    await scheduler.update(context, id, plan.version, patch);
    advance(1000);
    await scheduler.processDue(context);
    assert.deepEqual(attempts[1], attempts[0]);
    const paused = await scheduler.get(context, id);
    assert.equal(paused.state, 'paused');
    assert.equal(paused.nextFireAt, null);
    assert.equal(paused.lastFiredAt, null);
    const at = new Date(now() + 10_000).toISOString();
    const edited = await scheduler.update(context, id, paused.version, {
      rule: { kind: 'once', at },
    });
    const resumed = await scheduler.update(context, id, edited.version, { state: 'active' });
    assert.equal(resumed.nextFireAt, at);
    advance(10_000);
    await scheduler.processDue(context);
    assert.equal(attempts.length, 3);
    assert.equal(attempts[2].plannedAt, at);
    assert.equal((await scheduler.get(context, id)).state, 'completed');
  });
}

test('cancelled retry preserves a one-time schedule moved to Main at a future time', async (t) => {
  const { scheduler, plan, attempts, advance, now } = await pendingOneTime(t);
  const target = { type: 'main_session', id: 'main' };
  const at = new Date(now() + 10_000).toISOString();
  await scheduler.update(context, plan.scheduleId, plan.version, {
    target,
    rule: { kind: 'once', at },
    instruction: 'Edited instruction',
  });
  advance(1000);
  await scheduler.processDue(context);
  assert.deepEqual(attempts[1], attempts[0]);
  assert.equal((await scheduler.get(context, plan.scheduleId)).nextFireAt, at);
  advance(9000);
  await scheduler.processDue(context);
  assert.equal(attempts.length, 3);
  assert.notEqual(attempts[2].requestId, attempts[0].requestId);
  assert.deepEqual(attempts[2].target, target);
  assert.equal(attempts[2].instruction, 'Edited instruction');
  assert.equal(attempts[2].plannedAt, at);
  assert.equal((await scheduler.get(context, plan.scheduleId)).state, 'completed');
});

test('cancelled retry preserves the last successful firing time', async (t) => {
  let attempts = 0;
  const { scheduler, advance } = await fixture(t, {
    dispatch: async () => {
      if (++attempts === 2) throw Error('lost receipt');
      return attempts === 1 ? 'accepted' : 'cancelled';
    },
  });
  const plan = await scheduler.create(context, { ...fields, operationId: 'previous' });
  advance(10_000);
  await scheduler.processDue(context);
  const first = await scheduler.get(context, plan.scheduleId);
  assert.equal(first.lastFiredAt, plan.nextFireAt);
  advance(10_000);
  await assert.rejects(scheduler.processDue(context), /lost receipt/);
  advance(1000);
  await scheduler.processDue(context);
  const current = await scheduler.get(context, plan.scheduleId);
  assert.equal(current.state, 'cancelled');
  assert.equal(current.lastFiredAt, first.lastFiredAt);
});

test('deferred Goal parks without reads and only matching wake resumes it; expiry skips one occurrence', async (t) => {
  let paused = true;
  let calls = 0;
  const f = await fixture(t, {
    dispatch: async () => {
      calls++;
      return paused ? 'deferred' : 'accepted';
    },
  });
  const target = { type: 'goal_session', id: 'goal-session' };
  const plan = await f.scheduler.create(context, {
    ...fields,
    operationId: 'parked',
    target,
    startWindowSeconds: 2,
  });
  f.advance(10_000);
  await f.scheduler.processDue(context);
  const before = { ...f.reads };
  f.advance(5000);
  await f.scheduler.processDue(context);
  await f.scheduler.resume(context, { ...target, id: 'different' });
  await f.scheduler.processDue(context);
  assert.deepEqual(f.reads, before);
  paused = false;
  await f.scheduler.resume(context, target);
  await f.scheduler.processDue(context);
  assert.equal(calls, 1, 'expired occurrence is not submitted on wake');
  assert.equal((await f.scheduler.get(context, plan.scheduleId)).state, 'active');
  f.advance(5000);
  await f.scheduler.processDue(context);
  assert.equal(calls, 2);
});

test('multi-time edits keep one identity, skip cross-products and coalesce missed times on restart', async (t) => {
  const f = await fixture(t);
  const initial = await f.scheduler.create(context, {
    ...fields,
    operationId: 'times',
    startWindowSeconds: 3600,
  });
  const rule = {
    kind: 'cron',
    expression: '30 11 * * *',
    additionalExpressions: ['15 18 * * *', '30 11 * * 0'],
  };
  const timing = { rule, timezone: 'Asia/Shanghai' };
  const projected = previewSchedule(initial, timing, f.now());
  assert.deepEqual(projected.upcoming, [
    '2026-11-01T03:30:00.000Z',
    '2026-11-01T10:15:00.000Z',
    '2026-11-02T03:30:00.000Z',
  ]);
  await assert.rejects(
    f.scheduler.update(context, initial.scheduleId, initial.version, {
      rule: { ...rule, additionalExpressions: ['not-a-rule'] },
    }),
    { code: 'invalid_request' },
  );
  const saved = await f.scheduler.update(context, initial.scheduleId, initial.version, timing);
  assert.equal(saved.nextFireAt, projected.upcoming[0]);
  f.advance(210 * 60000);
  await f.scheduler.processDue(context);
  assert.deepEqual(
    f.deliveries.map((d) => d.plannedAt),
    projected.upcoming.slice(0, 1),
  );
  assert.equal(
    (await f.scheduler.get(context, saved.scheduleId)).nextFireAt,
    projected.upcoming[1],
  );
  await f.scheduler.close();
  const restarted = f.make();
  f.advance(24 * 3600000 + 60000);
  await restarted.processDue(context);
  assert.deepEqual(
    f.deliveries.map((d) => d.plannedAt),
    [projected.upcoming[0], projected.upcoming[2]],
  );
  assert.equal(
    (await restarted.get(context, saved.scheduleId)).nextFireAt,
    '2026-11-02T10:15:00.000Z',
  );
});

test('an interval preview keeps the active phase and starts fresh when resumed or edited', async (t) => {
  const f = await fixture(t);
  const current = await f.scheduler.create(context, { ...fields, operationId: 'interval-preview' });
  f.advance(1700);
  assert.equal(previewSchedule(current, current, f.now()).upcoming[0], current.nextFireAt);
  assert.equal(
    previewSchedule({ ...current, state: 'paused' }, current, f.now()).upcoming[0],
    new Date(f.now() + 10000).toISOString(),
  );
  assert.equal(
    previewSchedule(current, { ...current, rule: { kind: 'interval', seconds: 7 } }, f.now())
      .upcoming[0],
    new Date(f.now() + 7000).toISOString(),
  );
});
