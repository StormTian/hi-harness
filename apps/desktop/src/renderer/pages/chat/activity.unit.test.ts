import assert from 'node:assert/strict';
import test from 'node:test';
import type { EventRecord } from '@hi-harness/contracts';
import { eventContent, eventState, needsReceiptReview } from './activity.js';

const event: EventRecord = {
  eventId: 'mail-1',
  received: {
    event: {
      request_id: 'mail-1',
      timestamp: '2026-11-01T08:00:00Z',
      client: { os: 'service', app: 'mail', detail: {} },
      body: { subject: '周末行程', from: '我自己', text: '周六上午出发。\n请准备随身清单。' },
    },
    receive_timestamp: '2026-11-01T08:00:01Z',
  },
  evaluation: {
    status: 'decided',
    batchId: 'batch-1',
    decisions: [{ target: { type: 'goal_session', id: 'goal-session-1' }, tag: 'wait' }],
  },
  delivery: {
    status: 'accepted',
    receipt: { batch_id: 'batch-1', status: 'accepted' },
    receivedAt: '2026-11-01T08:00:02Z',
  },
};

test('a receipt preserves wait; a do receipt confirms arrangement rather than execution', () => {
  assert.equal(eventState(event, true), '等待后续信息');
  const actionable: EventRecord = {
    ...event,
    evaluation: {
      status: 'decided',
      batchId: 'batch-2',
      decisions: [{ target: { type: 'goal_session', id: 'goal-session-1' }, tag: 'do' }],
    },
  };
  assert.equal(eventState(actionable, true), '已交给会话');
  assert.equal(
    eventState(
      { ...actionable, delivery: { status: 'pending', reason: 'receipt_unconfirmed' } },
      true,
    ),
    '交接结果待核对',
  );
});

test('an uncertain legacy receipt requires review without relabeling the successful decision', () => {
  const legacy: EventRecord = {
    ...event,
    evaluation: {
      status: 'decided',
      batchId: 'legacy-batch',
      decisions: [{ target: { type: 'goal_session', id: 'goal-session-1' }, tag: 'do' }],
    },
    delivery: { status: 'pending', reason: 'legacy_receipt_unconfirmed' },
  };
  assert.equal(needsReceiptReview(legacy), true);
  assert.equal(eventState(legacy, true), '之前的处理结果需要核对');
  assert.equal(legacy.evaluation!.status, 'decided');
});

test('Webhook previews use readable fields or the actual JSON, including scalar values', () => {
  const content = (body: EventRecord['received']['event']['body']) =>
    eventContent({
      ...event,
      received: {
        ...event.received,
        event: {
          ...event.received.event,
          body,
          client: { os: 'service', app: 'webhook', detail: { plugin_id: 'webhook' } },
        },
      },
    });
  const readable = content({ title: 'Docked', text: 'Ready', extra: 1 });
  assert.equal(readable.title, 'Docked');
  assert.equal(readable.text, 'Ready');
  for (const body of [
    { messages: [{ count: 3 }] },
    { title: ' ', text: false },
    [1, null],
    null,
    false,
    0,
    'text',
    '',
  ])
    assert.deepEqual(JSON.parse(content(body).title), body);
  assert.equal(
    content({ b: 1, a: { d: 2, c: 3 } }).title,
    content({ a: { c: 3, d: 2 }, b: 1 }).title,
  );
  assert.equal(content({ long: 'a'.repeat(300) }).title.length, 120);
});

test('batched activity keeps each new message in source order without including history', () => {
  const record: EventRecord = {
    ...event,
    received: {
      ...event.received,
      event: {
        ...event.received.event,
        body: {
          type: 'im.messages',
          title: '发布讨论',
          messages: [
            {
              sender: { relation: 'other', name: '项目同事' },
              sentAt: '2026-11-03T12:31:39Z',
              text: '@我 今天可以发布吗？\n检查已经完成。',
            },
            {
              sender: { relation: 'self', name: '我的姓名' },
              sentAt: '2026-11-03T12:31:45Z',
              text: '我来确认。',
            },
          ],
        },
        context: { messages: [{ text: '昨天讨论的历史消息。' }] },
      },
    },
  };
  assert.deepEqual(eventContent(record), {
    title: '发布讨论',
    sender: '',
    text: '@我 今天可以发布吗？\n检查已经完成。\n我来确认。',
    messages: [
      {
        sender: '项目同事',
        sentAt: '2026-11-03T12:31:39Z',
        text: '@我 今天可以发布吗？\n检查已经完成。',
      },
      { sender: '我', sentAt: '2026-11-03T12:31:45Z', text: '我来确认。' },
    ],
  });
});
