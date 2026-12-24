import assert from 'node:assert/strict';
import test from 'node:test';
import { snapshotEvents } from '../dist/snapshot-events.js';

const run = { runId: 'current', status: 'running' };

const chunk = (sequence, itemId, text, mode = 'append') => ({
  type: 'text',
  nativeRunId: 'native',
  sequence,
  itemId,
  mode,
  text,
});

test('150 text deltas replay in full with just one replacement ahead of the live tail', () => {
  const events = Array.from({ length: 150 }, (_, i) => chunk(i + 1, 'answer', String(i)));
  const original = structuredClone(events);
  const rows = snapshotEvents({ run, events });
  assert.equal(rows.length, 101);
  assert.ok(rows.every((row) => row.runId === run.runId));
  const projected = rows.map(({ event }) => event);
  assert.equal(projected[0].mode, 'replace');
  assert.deepEqual(projected.slice(1), original.slice(-100));
  assert.equal(
    projected.reduce((text, e) => (e.mode === 'replace' ? e.text : text + e.text), ''),
    original.map((e) => e.text).join(''),
  );
  assert.deepEqual(events, original);
});

test('interleaved text items fold independently in first-seen order around pending prompts', () => {
  const approval = { type: 'approval_required', approvalRef: 'a', sequence: 2 };
  const question = { type: 'user_input_required', request: { id: 'a' }, sequence: 5 };
  const tail = [
    chunk(8, 'b', 'new', 'replace'),
    ...Array.from({ length: 99 }, (_, i) => chunk(i + 9, 'a', '.')),
  ];
  const events = [
    chunk(1, 'a', 'obsolete'),
    approval,
    chunk(3, 'b', 'second'),
    chunk(4, 'a', 'first', 'replace'),
    question,
    chunk(6, 'b', '!'),
    chunk(7, 'a', '?'),
    ...tail,
  ];
  assert.deepEqual(
    snapshotEvents({ run, events }).map(({ event }) => event),
    [
      chunk(1, 'a', 'first?', 'replace'),
      approval,
      chunk(3, 'b', 'second!', 'replace'),
      question,
      ...tail,
    ],
  );
  assert.deepEqual(
    snapshotEvents({ run, events: tail }).map(({ event }) => event),
    tail,
  );
});

test('live tool previews preserve diagnostics without modifying the full run detail', () => {
  const large = 'x'.repeat(16384);
  const input = JSON.stringify({ large, name: 'guide' });
  const output = JSON.stringify({ large, details: { error: 'E_EXTENSION_BUSY' } });
  const result = { large };
  const events = [
    { type: 'tool_started', name: 'skill', input },
    { type: 'tool_completed', failed: true, output, result },
    { type: 'tool_started', name: 'search', input: large },
    { type: 'tool_completed', failed: false, output: large, result },
    { type: 'tool_completed', failed: true, output: large, errorCode: 'timeout' },
  ];
  const original = structuredClone(events);
  const projected = snapshotEvents({ run, events }).map(({ event }) => event);
  assert.deepEqual(JSON.parse(projected[0].input), { name: 'guide' });
  assert.equal(JSON.parse(projected[1].output).details.error, 'E_EXTENSION_BUSY');
  assert.ok(projected[2].input.length <= 512);
  assert.ok(projected[3].output.length <= 512);
  assert.ok(projected[4].output.length <= 512);
  assert.equal(projected[4].errorCode, 'timeout');
  assert.ok(projected.every((event) => !('result' in event)));
  assert.deepEqual(events, original);
});

test('only unresolved older prompts precede the current run tail, in event order', () => {
  const approval = { type: 'approval_required', approvalRef: 'same' };
  const question = { type: 'user_input_required', request: { id: 'same' } };
  const tail = [
    ...Array.from({ length: 98 }, (_, sequence) => ({ type: 'text', sequence })),
    { type: 'approval_resolved', approvalRef: 'done' },
    { type: 'user_input_resolved', requestId: 'answered' },
  ];
  const events = [
    approval,
    question,
    { ...approval, approvalRef: 'done' },
    { ...question, request: { id: 'answered' } },
    { type: 'started' },
    ...tail,
  ];
  assert.deepEqual(
    snapshotEvents({ run, events }),
    [approval, question, ...tail].map((event) => ({ runId: run.runId, event })),
  );
  assert.deepEqual(snapshotEvents(undefined), []);
});

test('preview truncation never splits UTF-16 surrogate pairs in tool inputs or outputs', () => {
  const cases = [
    { label: 'emoji straddling boundary', text: 'x'.repeat(510) + '😀tail', expectedEnd: 'x…' },
    {
      label: 'supplementary CJK straddling boundary',
      text: 'x'.repeat(510) + '𠀀tail',
      expectedEnd: 'x…',
    },
    {
      label: 'emoji fitting before ellipsis',
      text: 'x'.repeat(509) + '😀tail',
      expectedEnd: '😀…',
    },
    { label: 'BMP CJK at boundary', text: 'x'.repeat(510) + '字tail', expectedEnd: '字…' },
  ];
  for (const { label, text, expectedEnd } of cases) {
    const projected = snapshotEvents({
      run,
      events: [
        { type: 'tool_started', name: 'search', input: text },
        { type: 'tool_completed', failed: false, output: text },
      ],
    }).map(({ event }) => event);
    for (const value of [projected[0].input, projected[1].output]) {
      assert.ok(value.length <= 512, `${label}: length ${value.length} exceeds 512`);
      assert.ok(value.isWellFormed(), `${label}: produced malformed UTF-16 surrogate`);
      assert.ok(value.endsWith(expectedEnd), `${label}: expected suffix ${expectedEnd}`);
      assert.doesNotMatch(JSON.stringify({ value }), /\\ud[89a-f][0-9a-f]{2}/i, label);
    }
  }
});

test('duplicate and re-required older prompts preserve only the latest unresolved occurrence in order', () => {
  const first = { type: 'approval_required', approvalRef: 'a', sequence: 1 };
  const second = { type: 'approval_required', approvalRef: 'b', sequence: 2 };
  const updatedFirst = { type: 'approval_required', approvalRef: 'a', sequence: 3 };
  const resolvedB = { type: 'approval_resolved', approvalRef: 'b', sequence: 4 };
  const reRequiredB = { type: 'approval_required', approvalRef: 'b', sequence: 5 };
  const replacedInTail = { type: 'approval_required', approvalRef: 'c', sequence: 6 };
  const tailPrompt = { type: 'approval_required', approvalRef: 'c', sequence: 106 };
  const tail = [
    ...Array.from({ length: 99 }, (_, index) => ({ type: 'text', sequence: 7 + index })),
    tailPrompt,
  ];
  const events = [first, second, updatedFirst, resolvedB, reRequiredB, replacedInTail, ...tail];
  assert.deepEqual(
    snapshotEvents({ run, events }),
    [updatedFirst, reRequiredB, ...tail].map((event) => ({ runId: run.runId, event })),
  );
});
