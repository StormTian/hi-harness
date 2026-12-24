import assert from 'node:assert/strict';
import test from 'node:test';
import { eventIdFromRequestId } from '../../packages/contracts/dist/event-id.js';
import { goalEventMaterial, renderEventBatches } from '../../packages/context/dist/index.js';
import { createSourceToolService } from '../../packages/tools/dist/index.js';
import { withEventContext } from '../../apps/runtime-service/dist/bootstrap/events/event-routing.js';

const time = '2026-12-01T00:00:00Z';
const context = {
  scope: { tenantId: 'local', accountId: 'a', agentId: 'default' },
  principalId: 'owner',
  requestId: 'request',
  traceId: 'trace',
};
const eventId = eventIdFromRequestId('r0');
function batch(bodies, goal = false) {
  return {
    batch_id: 'b',
    events: bodies.map((body, i) => ({
      event: {
        request_id: 'r' + i,
        body,
        context: { private: 'metadata' },
        client: { app: 'calendar', os: 'linux', detail: {} },
        timestamp: time,
      },
      receive_timestamp: time,
      decision_result: {
        target: goal ? { type: 'goal_session', id: 'g' } : { type: 'main_session', id: 'main' },
        tag: i ? 'wait' : 'do',
      },
    })),
  };
}
function reader(body) {
  const record = {
    eventId,
    received: { event: batch([body]).events[0].event, receive_timestamp: time },
    evaluation: null,
  };
  const tools = createSourceToolService({
    async get(ctx, id) {
      assert.equal(ctx, context);
      return id === eventId ? record : null;
    },
    async search(_, filter) {
      return { items: [filter] };
    },
  });
  return async (input) => tools.invoke(context, { callId: 'call', name: 'events_search', input });
}
test('small deliveries are identical; oversize input preserves order, typed short bodies and both edges', () => {
  const short = batch([{ n: 1 }, false, null]);
  assert.deepEqual(renderEventBatches([short], false).texts, [JSON.stringify(short)]);
  assert.deepEqual(renderEventBatches([short], true).texts, [goalEventMaterial(short)]);
  const mixed = batch(['start' + '🌷'.repeat(25000) + 'end', { n: 7 }, false, null]);
  const [raw] = renderEventBatches([mixed], false).texts;
  const m = JSON.parse(raw);
  assert.equal(m.partial, true);
  assert.deepEqual(
    m.events.map((row) => row.tag),
    ['do', 'wait', 'wait', 'wait'],
  );
  assert.equal(m.events[0].eventId, eventId);
  assert.ok(m.events[0].head.startsWith('start') && m.events[0].tail.endsWith('end'));
  assert.ok(m.events[0].head.isWellFormed() && m.events[0].tail.isWellFormed());
  assert.deepEqual(
    m.events.slice(1).map((row) => row.body),
    [{ n: 7 }, false, null],
  );
  assert.equal(mixed.events[0].event.body.length, 50008);
});
test('escaped material shares one allowance across active and held batches', () => {
  const inputs = Array.from({ length: 4 }, () => batch(Array(24).fill('\u0000"\n🌷'.repeat(500))));
  const pages = renderEventBatches(inputs, false).texts;
  assert.ok(pages.join('').length <= 24576);
  for (const text of pages) assert.equal(JSON.parse(text).events.length, 24);
});
test('goal deliveries isolate targets and keep the host handoff; missing capability preserves full body', async () => {
  const delivery = batch(['first' + 'x'.repeat(60000) + 'last'], true);
  delivery.events.push(...batch(['OTHER_TARGET']).events);
  const compiler = withEventContext(
    () => ({
      getDelivery: async () => ({
        batch: delivery,
        dispatchBatchId: 'dispatch',
        summary: 'handoff',
      }),
    }),
    { compile: async (_, input) => input },
  );
  const trigger = { messageId: 't', seq: 2, text: 'summary' };
  const input = {
    trigger,
    messages: [
      trigger,
      { messageId: 'h', seq: 1, sourceRef: 'event:b', text: JSON.stringify(delivery) },
    ],
    conversation: { purpose: 'goal' },
    goalContext: { goal: { goalSessionId: 'g' } },
    inputTrigger: { kind: 'event', sourceId: 'b', summary: 'ready' },
  };
  const projected = await compiler.compile(context, { ...input, eventPaging: true });
  for (const text of [projected.eventBatchText, projected.messages[1].text]) {
    assert.doesNotMatch(text, /metadata|OTHER_TARGET|calendar|xxxx{4000}/);
    assert.equal(JSON.parse(text).summary, 'handoff');
    assert.equal(JSON.parse(text).events[0].eventId, eventId);
  }
  const original = await compiler.compile(context, input);
  assert.equal(original.eventBatchText, undefined);
  assert.equal(original.eventBatch.events[0].event.body.length, 60009);
  assert.match(original.messages[1].text, /x{60000}/);
});
test('Main queues share an allowance, leaving human text, prior deliveries and host actions unchanged', async () => {
  const pending = JSON.stringify(batch(['Q'.repeat(15000)]));
  const active = batch([{ instruction: 'schedule', body: 'X'.repeat(15000) }]);
  active.events[0].event.client.app = 'hh.scheduler';
  const compiler = withEventContext(() => ({ getDelivery: async () => ({ batch: active }) }), {
    compile: async (_, input) => input,
  });
  const trigger = { messageId: 't', seq: 4, text: 'summary' };
  const messages = [
    { messageId: 'old', seq: 1, text: pending, sourceRef: 'event:b' },
    { messageId: 'h', seq: 2, text: pending, sourceRef: 'event:b' },
    { messageId: 'human', seq: 3, text: pending },
    trigger,
  ];
  const result = await compiler.compile(context, {
    trigger,
    messages,
    conversation: { purpose: 'main', conversationId: 'main' },
    binding: { acceptedThroughSeq: 1 },
    runTrigger: { kind: 'event', sourceId: 'b', summary: 'ready' },
    eventPaging: true,
  });
  assert.ok(result.eventBatchText.length + result.messages[1].text.length <= 24576);
  assert.equal(JSON.parse(result.messages[1].text).partial, true);
  assert.equal(result.messages[0].text, pending);
  assert.equal(result.messages[2].text, pending);
  assert.equal(result.backgroundTask.instruction, 'schedule');
});
test('pages reassemble strings and structured bodies exactly, even across emoji boundaries', async () => {
  for (const body of [
    'a'.repeat(2047) + '🍎' + '中'.repeat(5000),
    { data: '\n"'.repeat(6000) },
    null,
    false,
    '',
  ]) {
    const read = reader(body);
    let offset = 0,
      joined = '';
    do {
      const {
        output: {
          items: [item],
        },
      } = await read({ eventId, page: { offset } });
      assert.equal(item.start, offset);
      assert.ok(item.text.length <= 2048 && item.text.isWellFormed());
      joined += item.text;
      assert.ok(item.next === null || item.next > offset);
      offset = item.next;
    } while (offset !== null);
    assert.equal(joined, typeof body === 'string' ? body : JSON.stringify(body));
  }
});
test('literal search locates overlapping hits deep inside an event without returning the entire record', async () => {
  const read = reader('a'.repeat(100000) + '[.][.][.]' + 'b'.repeat(100000));
  let offset = 0;
  for (const match of [100000, 100003, null]) {
    const {
      output: {
        items: [item],
      },
    } = await read({ eventId, page: { find: '[.][.]', offset } });
    assert.equal(item.match, match);
    if (match !== null) {
      assert.ok(item.text.includes('[.][.]'));
      assert.ok(item.text.length <= 2048);
    }
    offset = item.next;
  }
  assert.equal(offset, null);
  const full = await read({ eventId, page: { field: 'event', find: 'metadata' } });
  assert.match(full.output.items[0].text, /metadata/);
});
test('page requires a scoped ID, rejects incompatible filters and preserves legacy lookup', async () => {
  const read = reader('original');
  for (const input of [
    { page: {} },
    { eventId, limit: 1 },
    { eventId, page: { find: '' } },
    { eventId, page: { offset: -1 } },
    { eventId, page: { offset: 0.1 } },
    { eventId, page: { find: 'a'.repeat(257) } },
    { eventId, page: { field: 'secret' } },
  ])
    assert.equal((await read(input)).isError, true);
  assert.deepEqual((await read({ eventId: 'missing', page: {} })).output, { items: [] });
  assert.equal((await read({ eventId })).output.items[0].received.event.body, 'original');
  assert.deepEqual((await read({ query: 'abc' })).output.items, [{ query: 'abc' }]);
});

test('a per-run tool restriction restores the original material without widening permissions', async () => {
  const delivery = batch(['x'.repeat(50000)]);
  let reads = 0;
  const compiler = withEventContext(
    () => ({
      getDelivery: async () => {
        reads++;
        return { batch: delivery };
      },
    }),
    {
      compile: async (_, input) => ({
        instruction: input.eventBatchText ?? JSON.stringify(input.eventBatch),
        runtime: { toolNames: [] },
      }),
    },
  );
  const pack = await compiler.compile(context, {
    conversation: { purpose: 'main', conversationId: 'main' },
    messages: [],
    trigger: { messageId: 't' },
    runTrigger: { kind: 'event', sourceId: 'b', summary: 'ready' },
    eventPaging: true,
  });
  assert.deepEqual(pack.runtime.toolNames, []);
  assert.equal(pack.instruction, JSON.stringify(delivery));
  assert.equal(reads, 1);
});

test('the shorter body stays whole when only one event can fit', () => {
  const short = 's'.repeat(12500);
  const long = 'l'.repeat(14000);
  for (const bodies of [
    [long, short],
    [short, long],
  ]) {
    const [text] = renderEventBatches([batch(bodies)], false).texts;
    const rows = JSON.parse(text).events;
    assert.ok(text.length <= 24576);
    assert.equal(rows[bodies.indexOf(short)].body?.length, short.length);
    assert.ok(rows[bodies.indexOf(long)].head && rows[bodies.indexOf(long)].tail);
  }
});
test('empty projections consume no space in a dense batch', () => {
  const input = batch(Array(200).fill('x'.repeat(30000)));
  const [index] = renderEventBatches([{ ...input, batch_id: 'b'.repeat(25000) }], false).texts;
  const required = index.length - 25000;
  input.batch_id = 'b'.repeat(24576 - required - 22);
  const [text] = renderEventBatches([input], false).texts;
  assert.equal(text.length, 24576);
  assert.equal(JSON.parse(text).events.filter((row) => row.head).length, 1);
});

test('a short action stays whole among 127 long messages', () => {
  const action = '中'.repeat(50) + '暂停转账' + '文'.repeat(50);
  const input = batch([action, ...Array(127).fill('x'.repeat(1200))]);
  const [text] = renderEventBatches([input], false).texts;
  const rows = JSON.parse(text).events;
  assert.equal(rows[0].body, action);
  assert.equal(rows.length, 128);
  assert.ok(rows.slice(1).every((row) => row.head && row.tail));
  assert.ok(text.length <= 24576);
});

test('held logs cannot crowd a short action out of the shared preview', () => {
  const active = batch(['暂停转账', '请先确认', ...Array(126).fill('x'.repeat(1200))]);
  active.events.reverse();
  const held = batch(Array(112).fill('y'.repeat(1200)));
  held.batch_id = 'held';
  for (const { event, decision_result } of held.events) {
    event.request_id = 'held-' + event.request_id;
    decision_result.tag = 'wait';
  }
  const original = structuredClone(active);
  const texts = renderEventBatches([active, held], false).texts;
  const rows = JSON.parse(texts[0]).events;
  assert.deepEqual(active, original);
  assert.deepEqual(
    rows.map((row) => row.eventId),
    active.events.map(({ event }) => eventIdFromRequestId(event.request_id)),
  );
  assert.equal(rows.at(-1).body, '暂停转账');
  assert.equal(rows.at(-2).body, '请先确认');
  assert.equal(JSON.parse(texts[1]).events.length, 112);
  assert.ok(texts.join('').length <= 24576);
});
