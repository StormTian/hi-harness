import assert from 'node:assert/strict';
import test from 'node:test';
import type { ChatSnapshot, RuntimeEvent } from '@hi-harness/contracts';
import { currentRunProgress, runToolLabel } from './run-progress.js';
import { runToolNotice } from '../diagnostics/tool-diagnostics.js';

type Payload<T> = T extends RuntimeEvent ? Omit<T, 'sequence' | 'nativeRunId'> : never;

test('run details keep updating between replies and ignore events from other runs', () => {
  const events: ChatSnapshot['events'] = [];
  function push(payload: Payload<RuntimeEvent>, runId = 'current') {
    events.push({ runId, event: { ...payload, nativeRunId: runId, sequence: events.length + 1 } });
    return currentRunProgress(events, 'current');
  }
  assert.equal(push({ type: 'retrying', active: true }).retrying, true);
  assert.equal(push({ type: 'retrying', active: false }, 'other').retrying, true);
  assert.equal(push({ type: 'retrying', active: false }).retrying, false);
  push({ type: 'tool_completed', name: 'request_output', callId: 'intro', failed: false });
  assert.deepEqual(push({ type: 'terminal', state: 'succeeded' }, 'other'), {
    sequence: 4,
    ended: false,
    retrying: false,
  });
  assert.equal(push({ type: 'tool_started', name: 'read', callId: 'file' }).sequence, 6);
  assert.equal(push({ type: 'terminal', state: 'succeeded' }).ended, true);
});

test('execution details and inline failures use localized tool labels', () => {
  assert.equal(runToolLabel('skill', '{"name":"guide"}'), '读取技能 guide');
  assert.equal(runToolLabel('webSearch'), '检索网页');
  const runId = 'current';
  const base = { callId: 'a', nativeRunId: runId, sequence: 1, name: 'mcp__browser__open' };
  const failed = { ...base, type: 'tool_completed', failed: true } as const;
  function notice(name: string) {
    const events = [{ runId, event: { ...failed, name } }];
    return runToolNotice({ runId, events, status: 'failed' }, runToolLabel);
  }
  assert.equal(notice(base.name), '执行操作：调用失败');
  assert.equal(notice('CommandExecution'), '执行命令：调用失败');
});
