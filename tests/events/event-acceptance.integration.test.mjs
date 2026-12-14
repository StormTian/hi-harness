import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { openSqliteStorage } from '../../plugins/storage/sqlite/dist/index.js';
import {
  createEventService,
  createEventDecisionService,
} from '../../packages/events/dist/index.js';

const context = {
  scope: { tenantId: 'local', accountId: 'test', agentId: 'default' },
  principalId: 'user',
  requestId: 'r',
  traceId: 't',
};
const foreign = { ...context, scope: { ...context.scope, accountId: 'other', agentId: 'default' } };
const fixture = JSON.parse(
  await readFile(new URL('../fixtures/decision/input.json', import.meta.url), 'utf8'),
);
const { batch_id: _batch, events: sampleEvents, ...snapshot } = fixture;
const event = sampleEvents[0].event;
const { target: _target, ...untargeted } = event;

async function database(t) {
  const directory = await mkdtemp(join(tmpdir(), 'hh-ingestion-'));
  const options = { dataRoot: directory };
  let storage = await openSqliteStorage(options);
  t.after(async () => {
    await storage.close();
    await rm(directory, { recursive: true, force: true });
  });
  return {
    get storage() {
      return storage;
    },
    async reopen() {
      await storage.close();
      storage = await openSqliteStorage(options);
      return storage;
    },
  };
}
const decision = (evaluate) => createEventDecisionService({ evaluate });
const recordAll = async (ctx) => Object.fromEntries(ctx.questions.map(({ id }) => [id, 'record']));

test('ingestion acknowledges durable data without waiting for Decision; restart resumes it', async (t) => {
  const db = await database(t);
  let calls = 0;
  let service = createEventService({
    storage: db.storage,
    decision: decision(async (ctx) => {
      calls++;
      return recordAll(ctx);
    }),
    snapshot: async () => snapshot,
  });
  const receipt = await service.ingest(context, event);
  assert.equal(receipt.status, 'persisted');
  assert.equal(calls, 0);
  service = createEventService({
    storage: await db.reopen(),
    decision: decision(recordAll),
    snapshot: async () => snapshot,
  });
  assert.equal((await service.ingest(context, event)).status, 'duplicate');
  await service.processPending(context);
  const saved = await service.get(context, receipt.eventId);
  assert.equal(saved.evaluation.status, 'decided');
  const batch = await service.getBatch(context, saved.evaluation.batchId);
  assert.deepEqual(batch.input.events[0].event, event);
  assert.equal(batch.result.events[0].receive_timestamp, saved.received.receive_timestamp);
  assert.ok(saved.evaluation.decisions.every((entry) => entry.tag === 'record'));
  assert.equal('batch' in saved.evaluation, false);
  assert.equal(await service.getBatch(foreign, saved.evaluation.batchId), null);
  assert.equal(await service.get(foreign, receipt.eventId), null);
});

test('independent user-memory record is persisted and queued atomically without waking a target', async (t) => {
  const db = await database(t);
  let memoryWrites = 0;
  const service = createEventService({
    storage: db.storage,
    snapshot: async () => ({
      ...snapshot,
      memory_profile: 'USER.md：负责研发质量；企业职责：平台研发。',
    }),
    decision: decision(async (ctx) => {
      assert.ok(ctx.questions.length <= 3);
      return Object.fromEntries([
        ...ctx.questions.map(({ id }) => [id, 'record']),
        ...(ctx.memoryQuestions ?? []).map(({ id }) => [id, 'record']),
      ]);
    }),
    onDecided: async (tx, record) => {
      assert.equal(record.memoryDecision.tag, 'record');
      assert.ok(record.evaluation.decisions.every((d) => d.tag === 'trash'));
      await tx.put('memory-event-admissions', {
        id: record.eventId,
        expectedRevision: null,
        value: record,
      });
      memoryWrites++;
    },
    receiver: {
      accept: async () => {
        throw new Error('record must not wake a conversation');
      },
    },
  });
  const receipt = await service.ingest(context, { ...untargeted, request_id: 'user-memory-only' });
  await service.processPending(context);
  await service.processDeliveries(context);
  const event = await service.get(context, receipt.eventId);
  assert.equal(event.evaluation.status, 'decided');
  assert.equal(event.memoryDecision.tag, 'record');
  assert.equal(event.delivery, undefined);
  assert.equal(memoryWrites, 1);
  const batch = await service.getBatch(context, event.evaluation.batchId);
  assert.deepEqual(batch.result.memory_decisions, [
    { request_id: 'user-memory-only', tag: 'record' },
  ]);
  assert.ok(
    await db.storage.transaction(context, (tx) => tx.get('memory-event-admissions', event.eventId)),
  );
});

test('one event batch commits exact target groups including a multi-target event and survives retry and restart', async (t) => {
  const db = await database(t);
  const policy = { mode: 'main', intervalMinutes: 5, revision: 1 };
  let run,
    calls = 0;
  const deliveries = [];
  let holdRelease = true;
  const open = () =>
    createEventService({
      storage: db.storage,
      snapshot: async () => snapshot,
      processing: async () => policy,
      dispatchEvents: async (_, input) => {
        calls++;
        await run(input);
      },
      receiver: {
        admission: async (_, target) =>
          holdRelease && target.id === 'release' ? 'deferred' : 'ready',
        accept: async (_, delivery) => {
          deliveries.push(delivery);
          return { status: 'accepted', batch_id: delivery.deliveryId };
        },
      },
    });
  let service = open();
  const tick = () => service.processBatch(context, { ...policy }, new AbortController().signal);
  await tick();
  assert.equal(calls, 0);
  const [a, b, c, old] = await service.ingestBatch(
    context,
    [2, 8, 9, 16].map((age, index) => ({
      ...untargeted,
      request_id: 'dispatch-' + index,
      timestamp: new Date(Date.now() - age * 60_000).toISOString(),
    })),
  );
  run = async () => {};
  await assert.rejects(tick(), /not_submitted/);
  assert.ok((await service.get(context, old.eventId)).expiredAt);
  assert.equal((await service.get(context, a.eventId)).evaluation.status, 'pending');
  await db.reopen();
  service = open();
  const routes = [
    { target: 'release', eventIds: [a.eventId, b.eventId], summary: 'Release evidence' },
    { target: 'budget', eventIds: [a.eventId], summary: 'Budget evidence' },
  ];
  run = async ({ submit, instruction }) => {
    assert.ok(!instruction.includes(a.eventId));
    await assert.rejects(submit({ routes, noAction: [] }), /Missing event/);
    await assert.rejects(submit({ routes, noAction: [a.eventId, c.eventId] }), /Invalid event/);
    const payload = { routes, noAction: [c.eventId] };
    await submit(payload);
    await submit(payload);
    throw Error('native exit after commit');
  };
  await tick();
  await tick();
  assert.equal(calls, 2);
  await service.processDeliveries(context);
  assert.deepEqual(
    (await service.get(context, a.eventId)).handoffs
      .map(({ target, state }) => [target.id, state])
      .sort(),
    [
      ['budget', 'accepted'],
      ['release', 'queued'],
    ],
  );
  holdRelease = false;
  await service.processDeliveries(context);
  assert.deepEqual(
    deliveries.map((d) => [d.summary, d.batch.events.map((e) => e.event.request_id).sort()]).sort(),
    [
      ['Budget evidence', ['dispatch-0']],
      ['Release evidence', ['dispatch-0', 'dispatch-1']],
    ],
  );
  assert.equal((await service.get(context, c.eventId)).delivery, undefined);
  assert.equal((await service.get(context, a.eventId)).delivery.status, 'accepted');
});

test('a dispatch snapshot sees all Main candidates even when a Goal-only event arrives first', async (t) => {
  const { storage } = await database(t);
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const policy = { mode: 'main', intervalMinutes: 5, revision: 1 };
  const main = { type: 'main_session', id: 'main' };
  const requests = [];
  const service = createEventService({
    storage,
    processing: async () => policy,
    snapshot: async (_, first, eligibleMainEvents) => {
      requests.push({
        first: first.event.request_id,
        candidates: eligibleMainEvents.map(({ event }) => event.request_id),
      });
      return {
        ...snapshot,
        routing_rules: [
          ...snapshot.routing_rules,
          { target: main, description: 'Main', progress: '', todo: [] },
        ],
      };
    },
    dispatchEvents: async (_, { submit }) => {
      await submit({ routes: [], noAction: receipts.map(({ eventId }) => eventId) });
    },
  });
  const timestamp = new Date().toISOString();
  const receipts = [];
  for (const source of [
    { ...event, request_id: 'goal-only' },
    { ...untargeted, request_id: 'untargeted' },
    { ...untargeted, request_id: 'main-only', target: main },
    { ...untargeted, request_id: 'pending-goal' },
  ]) {
    receipts.push(await service.ingest(context, { ...source, timestamp }));
    t.mock.timers.tick(1000);
  }
  await storage.transaction(
    context,
    async (tx) => {
      const row = await tx.get('event_queue', receipts[3].eventId);
      await tx.put('event_queue', {
        id: row.id,
        expectedRevision: row.revision,
        value: { ...row.value, state: 'pending', targets: [event.target] },
      });
    },
    { stream: 'events' },
  );
  await service.processBatch(context, policy, new AbortController().signal);
  assert.deepEqual(requests, [{ first: 'goal-only', candidates: ['untargeted', 'main-only'] }]);
});

test('a superseded batch cannot submit after mode changes and its queue stays consumable', async (t) => {
  const db = await database(t);
  const policy = { mode: 'main', intervalMinutes: 60, revision: 1 };
  let receipt;
  const service = createEventService({
    storage: db.storage,
    decision: decision(recordAll),
    snapshot: async () => snapshot,
    processing: async () => policy,
    decisionEnabled: async () => policy.mode === 'dedicated',
    dispatchEvents: async (_, input) => {
      policy.mode = 'dedicated';
      policy.revision++;
      await input.submit({ routes: [], noAction: [receipt.eventId] });
    },
  });
  receipt = await service.ingest(context, {
    ...untargeted,
    timestamp: new Date(Date.now() - 65 * 60_000).toISOString(),
  });
  await assert.rejects(
    service.processBatch(context, { ...policy }, new AbortController().signal),
    /mode changed/,
  );
  await service.processPending(context);
  assert.equal((await service.get(context, receipt.eventId)).evaluation.status, 'decided');
});

test('one window reads all 300 originals from a temporary file and reopens a failed handoff', async (t) => {
  const { storage } = await database(t);
  const policy = { mode: 'main', intervalMinutes: 5, revision: 1 };
  const submitted = [];
  const sent = [];
  let materialPath;
  const service = createEventService({
    storage,
    processing: async () => policy,
    snapshot: async () => snapshot,
    dispatchEvents: async (_, { instruction, readMaterial, submit }) => {
      materialPath = /(?:^|\n)path: (.+)/.exec(instruction)[1];
      assert.ok(!instruction.includes('window-payload'));
      await assert.rejects(
        readMaterial({ path: materialPath + '.other' }),
        /Outside this event window/,
      );
      const raw = await readFile(materialPath, 'utf8');
      let content = '',
        next = {};
      do {
        const page = await readMaterial({ path: materialPath, ...next });
        content += page.content;
        next = page.next;
      } while (next);
      assert.equal(content, raw);
      const rows = content
        .trimEnd()
        .split('\n')
        .map((line) => JSON.parse(line));
      const ids = rows.map((row) => row.eventId);
      if (!submitted.length) {
        const huge = rows.find((row) => row.event.request_id === 'window-299');
        assert.equal(huge.event.body, 'window-payload-299-' + '界'.repeat(90000));
        assert.deepEqual(huge.event.client, untargeted.client);
        const match = await readMaterial({ path: materialPath, search: 'window-payload-42"' });
        assert.equal(JSON.parse(match.content).event.request_id, 'window-42');
      }
      submitted.push(ids.length);
      await submit({
        routes: [{ target: 'release', eventIds: ids.slice(0, 2), summary: 'Window update' }],
        noAction: ids.slice(2),
      });
    },
    receiver: {
      async accept(_, delivery) {
        sent.push(delivery);
        if (sent.length === 1) throw Error('receipt unavailable');
        return { status: 'accepted', batch_id: delivery.deliveryId };
      },
    },
  });
  const tick = () => service.processBatch(context, policy, new AbortController().signal);
  const original = (i) => ({
    ...untargeted,
    request_id: 'window-' + i,
    timestamp: new Date().toISOString(),
    body: 'window-payload-' + i + (i === 299 ? '-' + '界'.repeat(90000) : ''),
  });
  await service.ingestBatch(
    context,
    Array.from({ length: 300 }, (_, i) => original(i)),
  );
  await tick();
  await assert.rejects(readFile(materialPath), { code: 'ENOENT' });
  await tick();
  assert.deepEqual(submitted, [300]);
  await service.processDeliveries(context);
  await service.ingest(context, original(300));
  await tick();
  await service.processDeliveries(context);
  await service.processDeliveries(context);
  assert.deepEqual(sent[0], sent[1]);
  assert.deepEqual(submitted, [300, 1]);
  assert.equal(sent.length, 3);
});
