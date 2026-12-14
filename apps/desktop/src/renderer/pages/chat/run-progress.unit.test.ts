import assert from 'node:assert/strict';
import test from 'node:test';
import type { ChatSnapshot, RuntimeEvent } from '@hi-harness/contracts';
import { currentRunProgress, progressLabel } from './run-progress.js';

type Payload<T> = T extends RuntimeEvent ? Omit<T, 'sequence' | 'nativeRunId'> : never;

test('live activity follows the current run and settles overlapping calls independently', () => {
  const events: ChatSnapshot['events'] = [];
  function receive(payload: Payload<RuntimeEvent>, runId = 'current') {
    events.push({ runId, event: { ...payload, nativeRunId: runId, sequence: events.length + 1 } });
    return currentRunProgress(events, 'current').activity;
  }
  const read = {
    type: 'tool_started',
    callId: 'a',
    name: 'skill',
    input: '{"name":"guide"}',
  } as const;
  const search = { type: 'tool_started', callId: 'b', name: 'webSearch' } as const;
  assert.equal(receive(read, 'previous'), undefined);
  function action(activity: ReturnType<typeof receive>) {
    assert.ok(activity?.type === 'tool_started');
    return progressLabel(activity);
  }
  assert.equal(action(receive(read)), '正在读取技能 guide');
  assert.equal(action(receive(search)), '正在检索网页');
  const usage = {
    inputTokens: 1,
    cachedInputTokens: 0,
    outputTokens: 1,
    reasoningOutputTokens: 0,
    totalTokens: 2,
  };
  assert.equal(action(receive({ type: 'token_usage', usage })), '正在检索网页');
  assert.equal(
    action(receive({ type: 'tool_completed', callId: 'b', name: 'webSearch', failed: false })),
    '正在读取技能 guide',
  );
  assert.equal(receive({ type: 'retrying', active: true })?.type, 'retrying');
  assert.equal(action(receive({ type: 'retrying', active: false })), '正在读取技能 guide');
  const failed = receive({
    type: 'tool_completed',
    callId: 'a',
    name: 'skill',
    failed: true,
    output: 'private output',
  });
  assert.ok(failed?.type === 'tool_completed');
  assert.equal(progressLabel(failed), '步骤失败 · 读取技能 guide');
  const writing = receive({ type: 'text', text: 'private draft', mode: 'append', itemId: 'text' });
  assert.ok(writing?.type === 'text');
  assert.equal(progressLabel(writing), '正在组织回复');
});

test('a snapshot can begin with a tool result after its start has left the event window', () => {
  const { activity } = currentRunProgress(
    [
      {
        runId: 'current',
        event: {
          type: 'tool_completed',
          callId: 'a',
          name: 'read',
          failed: false,
          sequence: 102,
          nativeRunId: 'native',
        },
      },
    ],
    'current',
  );
  assert.ok(activity?.type === 'tool_completed');
  assert.equal(progressLabel(activity), '已完成 · 读取文件');
});

test('a delivered reply suppresses stale receipts and preserves ongoing tool activity', () => {
  const events: ChatSnapshot['events'] = [];
  function add(payload: Payload<RuntimeEvent>, runId = 'current') {
    events.push({ runId, event: { ...payload, nativeRunId: runId, sequence: events.length + 1 } });
  }
  const activity = (visible = true) => currentRunProgress(events, 'current', visible).activity;

  add({ type: 'tool_started', name: 'request_output', callId: 'reply' });
  assert.equal(activity(false)?.type, 'tool_started');
  assert.equal(activity(), undefined);
  add({ type: 'tool_completed', name: 'request_output', callId: 'reply', failed: false });
  assert.equal(activity(), undefined);
  add({ type: 'text', mode: 'append', itemId: 'close', text: 'wrap-up' });
  assert.equal(activity(), undefined);
  add({ type: 'tool_started', name: 'read', callId: 'other' }, 'another-run');
  assert.equal(activity(), undefined);
  add({ type: 'tool_started', name: 'webSearch', callId: 'search' });
  add({ type: 'tool_started', name: 'get_output_result', callId: 'receipt' });
  const search = activity();
  assert.ok(search?.type === 'tool_started');
  assert.equal(search.name, 'webSearch');
  add({ type: 'tool_completed', name: 'webSearch', callId: 'search', failed: false });
  assert.equal(activity(), undefined);
  add({ type: 'retrying', active: true });
  assert.equal(activity()?.type, 'retrying');
  add({ type: 'retrying', active: false });
  assert.equal(activity(), undefined);
});

test('progress stays visible between deliveries and only the current run can end it', () => {
  const events: ChatSnapshot['events'] = [];
  function push(payload: Payload<RuntimeEvent>, runId = 'current') {
    events.push({ runId, event: { ...payload, nativeRunId: runId, sequence: events.length + 1 } });
  }
  for (const callId of ['intro', 'example']) {
    push({ type: 'tool_started', name: 'request_output', callId });
    push({ type: 'tool_completed', name: 'request_output', callId, failed: false });
    push({ type: 'terminal', state: 'succeeded' }, 'another-run');
    const step = currentRunProgress(events, 'current', true);
    assert.equal(step.ended, false);
    assert.equal(step.activity, undefined);
    assert.equal(progressLabel(step.activity, { replyVisible: true }), '本轮仍在进行');
    assert.equal(
      progressLabel(step.activity, { replyVisible: true, slow: true }),
      '执行器暂未返回新进展',
    );
    assert.equal(currentRunProgress(events, 'current', false).activity, undefined);
  }
  push({ type: 'terminal', state: 'succeeded' });
  assert.equal(currentRunProgress(events, 'current', true).ended, true);
});
