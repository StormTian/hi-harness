import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { openSqliteStorage } from '../../plugins/storage/sqlite/dist/index.js';
import { createSchedulerService } from '../../packages/scheduler/dist/index.js';
import { createTaskNudge } from '../../apps/runtime-service/dist/bootstrap/goals/task-nudge.js';

const epoch = Date.parse('2026-11-16T08:00:00Z');
const context = {
  scope: { tenantId: 'local', accountId: 'a', agentId: 'default' },
  principalId: 'owner',
  requestId: 'request',
  traceId: 'trace',
};
const iso = (at) => new Date(at).toISOString();
const batchCollection = (ctx = context) =>
  `task-nudge-batches:${createHash('sha256').update(ctx.principalId).digest('hex')}`;

// Real SQLite and the real shared timing engine. Only the Conversation transport
// is controlled: accepted requests model its durable clientMessageId deduplication,
// not a real model or provider execution.
async function fixture(t) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: epoch });
  const root = await mkdtemp(join(tmpdir(), 'hh-task-nudge-'));
  const storage = await openSqliteStorage({ dataRoot: root });
  const accepted = new Map();
  const attempts = [];
  let loseAck = false;
  let adapter;
  let engine;
  const main = {
    accountId: context.scope.accountId,
    agentId: context.scope.agentId,
    conversationId: 'main',
    purpose: 'main',
    title: 'Main',
    createdAt: iso(epoch),
  };
  const conversations = {
    get: async (_ctx, id) => {
      assert.equal(id, main.conversationId);
      return main;
    },
    list: async () => [main],
    deliver: async (_context, request) => {
      attempts.push(structuredClone(request));
      const prior = accepted.get(request.clientMessageId);
      if (prior)
        assert.deepEqual(request, prior, 'same identity always has the same final request');
      else accepted.set(request.clientMessageId, structuredClone(request));
      if (loseAck) throw new Error('acknowledgement lost after durable acceptance');
      return { status: 'steering', duplicate: !!prior };
    },
  };
  async function start() {
    engine = createSchedulerService({
      storage,
      ingest: async () => assert.fail('Task reminders must not enter Event/Decision'),
      now: Date.now,
    });
    adapter = createTaskNudge({
      storage,
      conversations,
      scheduler: engine,
      enabled: () => true,
      now: Date.now,
    });
    await adapter.resume(context);
    await engine.resume(context);
    await engine.processDue(context);
  }
  async function stop() {
    await adapter?.close();
    await engine?.close();
    adapter = undefined;
    engine = undefined;
  }
  async function create(input = {}, ctx = context) {
    const result = await storage.tasks.create(ctx.scope, {
      owner: { conversationId: 'main' },
      title: '提醒任务',
      description: 'd',
      ...input,
    });
    assert.equal(result.status, 'created');
    return result.task;
  }
  async function update(task, patch, ctx = context) {
    const current = await storage.tasks.get(ctx.scope, task.taskId);
    const result = await storage.tasks.update(ctx.scope, {
      taskId: task.taskId,
      expectedRevision: current.revision,
      patch,
    });
    assert.equal(result.status, 'updated');
    await adapter.changed(ctx, task.taskId);
    return result.task;
  }
  t.after(async () => {
    await stop();
    await storage.close();
    await rm(root, { recursive: true, force: true });
  });
  return {
    storage,
    accepted,
    attempts,
    create,
    update,
    start,
    stop,
    get adapter() {
      return adapter;
    },
    loseAck(value) {
      loseAck = value;
    },
    async advance(ms) {
      t.mock.timers.tick(ms);
      await engine.processDue(context);
    },
  };
}

test('An unknown acknowledgement reserves members and immutable final text across mutation/restart', async (t) => {
  const f = await fixture(t);
  const tasks = [];
  for (let i = 0; i < 10; i++)
    tasks.push(await f.create({ title: `原始标题-${i}`, dueAt: iso(epoch - 1000) }));
  f.loseAck(true);
  await f.start();
  const firstRequests = new Map(f.accepted);
  assert.equal(firstRequests.size, 1);
  for (const request of firstRequests.values()) {
    assert.match(
      request.text,
      /When a tool to delegate work to an independent agent is available this turn and permissions allow it, prefer delegating independent, long-running work—especially when this conversation is handling multiple events or tasks concurrently; handle short tasks directly when idle or when delegation overhead outweighs the benefit\. Verify the returned deliverable before treating the task as done\./,
    );
    assert.doesNotMatch(
      request.text,
      /supports an asynchronous result|host explicitly guarantees|parent turn|proactively/i,
    );
  }
  const evidence = await f.storage.transaction(context, async (tx) => ({
    batches: (await tx.list(batchCollection(), { limit: 100 })).items,
  }));
  assert.equal(evidence.batches.length, 1);
  const batch = evidence.batches[0];
  assert.equal(batch.value.request.clientMessageId, `task-nudge:${batch.id}`);
  assert.deepEqual(
    new Set(batch.value.points),
    new Set(tasks.map((task) => `${task.taskId}:due:${epoch - 1000}`)),
  );
  for (const task of tasks) await f.update(task, { title: `变化-${task.taskId}` });
  await f.update(tasks[1], { dueAt: iso(epoch + 3600_000) });
  await f.update(tasks[2], { state: 'done' });
  const deleted = tasks[0];
  const current = await f.storage.tasks.get(context.scope, deleted.taskId);
  await f.storage.tasks.delete(context.scope, {
    taskId: deleted.taskId,
    expectedRevision: current.revision,
  });
  await f.adapter.changed(context, deleted.taskId);
  const afterMutation = await f.storage.transaction(context, (tx) =>
    tx.get(batchCollection(), batch.id),
  );
  assert.deepEqual(
    afterMutation,
    batch,
    'mutations never rebuild reserved membership or final text',
  );
  await f.stop();
  f.loseAck(false);
  await f.start();
  await f.advance(60_000);
  assert.equal(f.accepted.size, 1);
  for (const [id, request] of firstRequests) assert.deepEqual(f.accepted.get(id), request);
  assert.ok(f.attempts.length > 1, 'fixture really lost acknowledgements and replayed');
  for (const request of f.attempts) assert.doesNotMatch(request.text, /变化-/);
  for (const request of f.attempts)
    assert.equal(request.displayText, '', 'reminder prompts must not render as chat bubbles');
});
