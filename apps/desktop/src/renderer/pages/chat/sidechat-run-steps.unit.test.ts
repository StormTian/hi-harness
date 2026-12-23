import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { ManagedSidechatRunSummary, PendingSidechatRun } from './sidechat-run-summary.js';
import type { ChatSnapshot } from '@hi-harness/contracts';
import { runToolLabel } from './run-progress.js';
import {
  buildRunSteps,
  recordedRunSteps,
  displayCommand,
  runDuration,
  stepKind,
  summarizeSteps,
} from './sidechat-run-steps.js';

test('pair overlapping calls in start order across a bounded snapshot', () => {
  const events: ChatSnapshot['events'] = [];
  function add(type: 'tool_started' | 'tool_completed', callId: string, runId = 'r') {
    const base = {
      callId,
      name: 'CommandExecution',
      nativeRunId: runId,
      sequence: events.length + 1,
    };
    events.push({
      runId,
      event:
        type === 'tool_started'
          ? { ...base, type, input: callId }
          : { ...base, type, output: 'out ' + callId, failed: callId === 'b' },
    });
  }
  add('tool_started', 'a', 'previous');
  add('tool_completed', 'a');
  add('tool_started', 'b');
  add('tool_started', 'c');
  add('tool_completed', 'c');
  add('tool_completed', 'b');
  add('tool_started', 'b');
  const { steps, thinking } = buildRunSteps(events, 'r');
  assert.equal(thinking, false);
  assert.deepEqual(
    steps.map((s) => [s.input, s.output, s.warning, s.pending]),
    [
      ['', 'out a', undefined, false],
      ['b', 'out b', 'out b', false],
      ['c', 'out c', undefined, false],
      ['b', '', undefined, true],
    ],
  );
  assert.equal(summarizeSteps(steps), '运行 4 条命令');
  assert.deepEqual(buildRunSteps(undefined, 'r'), { steps: [], rows: [], thinking: true });
});

test('show descriptions or compact commands while preserving quoted arguments', () => {
  assert.equal(
    displayCommand('/bin/zsh -lc "cd /tmp/project && export CI=1; pnpm test && echo done"'),
    'pnpm test',
  );
  assert.equal(displayCommand('bash -c \'export A=1\ncd dir && echo "a && b"\''), 'echo "a && b"');
  assert.equal(displayCommand('{"cmd":"git status","description":"Check status"}'), 'Check status');
  assert.equal(displayCommand('{"command":"git   status"}'), 'git status');
  assert.equal(displayCommand('a'.repeat(100)), 'a'.repeat(79) + '…');
});

test('preview truncated wrappers and preserve shell arguments and redirections', () => {
  assert.equal(displayCommand('/bin/zsh -lc "cd /tmp/app && pnpm test …'), 'pnpm test …');
  assert.equal(displayCommand('pnpm test 2>&1 && echo done'), 'pnpm test 2>&1');
  assert.equal(displayCommand('echo a\\&b'), 'echo a\\&b');
  assert.equal(displayCommand('echo "a\\"; b" && done'), 'echo "a\\"; b"');
  assert.equal(displayCommand("echo 'a&b' &>log; done"), "echo 'a&b' &>log");
});

test('group aliases by first appearance and include only unclassified calls in the remainder', () => {
  const steps = [
    'CommandExecution',
    'Read',
    'exec_command',
    'apply_patch',
    'Grep',
    'webSearch',
    'custom',
  ].map((name) => ({ kind: stepKind(name) }) as const);
  assert.deepEqual(
    steps.map((s) => s.kind),
    ['command', 'read', 'command', 'edit', 'search', 'web', 'other'],
  );
  assert.equal(
    summarizeSteps(steps),
    '运行 2 条命令、读取 1 个文件、修改 1 个文件、搜索 1 次、搜索 1 次网页、其他 1 项',
  );
  assert.equal(summarizeSteps([]), '');
  assert.equal(runToolLabel('CommandExecution'), '执行命令');
  assert.equal(runToolLabel('custom'), '执行操作');
});

test('show interim text and first-line warnings without repeating a delivered or final reply', () => {
  const text = (sequence: number, value: string, mode: 'append' | 'replace', itemId = 'a') =>
    ({
      runId: 'r',
      event: { type: 'text', sequence, nativeRunId: 'r', text: value, itemId, mode },
    }) as const;
  const events: ChatSnapshot['events'] = [
    text(1, 'draft', 'append'),
    text(2, 'Checking', 'replace'),
    text(3, ' files', 'append'),
    {
      runId: 'r',
      event: {
        nativeRunId: 'r',
        sequence: 4,
        type: 'tool_completed',
        name: 'custom',
        callId: 'a',
        failed: true,
        output: '  MCP timed out\r\ndetails',
      },
    },
    text(5, 'Final reply', 'replace', 'b'),
  ];
  const feed = buildRunSteps(events, 'r');
  assert.equal(feed.thinking, true);
  assert.deepEqual(
    feed.rows.map((row) => (row.kind === 'text' ? row.text : row.warning)),
    ['Checking files', 'MCP timed out'],
  );
  assert.equal(feed.steps[0]?.output, '  MCP timed out\r\ndetails');
  assert.deepEqual(buildRunSteps(events, 'r', ['Checking files']).rows, feed.steps);
  assert.equal(runDuration(61.8), '1m 1s');
  assert.equal(runDuration(9.9), '9s');
});

test('live work is inline, success folds it and failure leaves warnings expanded', () => {
  const events: ChatSnapshot['events'] = [
    {
      runId: 'r',
      event: {
        nativeRunId: 'r',
        sequence: 1,
        type: 'tool_completed',
        name: 'private_tool',
        callId: 'a',
        failed: true,
        output: 'MCP timed out\nsecond line',
      },
    },
  ];
  function render(status: 'running' | 'failed' | 'succeeded') {
    return renderToStaticMarkup(
      createElement(ManagedSidechatRunSummary, {
        events,
        replies: undefined,
        waiting: undefined,
        conversationId: 'chat',
        async loadRun() {
          throw new Error('Unexpected read');
        },
        run: {
          runId: 'r',
          sessionId: 's',
          trigger: { kind: 'human', messageId: 'q' },
          status,
          startedAt: '2026-01-01T00:00:00Z',
          ...(status === 'running' ? {} : { endedAt: '2026-01-01T00:01:01Z' }),
          toolCalls: 1,
          failedToolCalls: 1,
        },
      }),
    );
  }
  const live = render('running');
  assert.match(live, /is-error.*MCP timed out/);
  assert.match(live, /思考中/);
  assert.doesNotMatch(live, /second line|private_tool|worked-toggle|查看过程/);
  const done = render('succeeded');
  assert.match(done, /aria-expanded="false".*已执行 1m 1s.*1 失败/);
  assert.doesNotMatch(done, /MCP timed out|查看过程|思考中/);
  assert.match(render('failed'), /aria-expanded="true".*MCP timed out/);
  assert.doesNotMatch(render('failed'), /查看过程/);
  events.push({
    runId: 'r',
    event: {
      nativeRunId: 'r',
      sequence: 2,
      type: 'tool_started',
      name: 'exec_command',
      callId: 'b',
      input: 'cd dir && git status',
    },
  });
  assert.match(render('running'), /processing-text">git status/);
  assert.doesNotMatch(render('running'), /思考中/);
});

test('summarize Codex native and namespaced web calls together', () => {
  const steps = ['webSearch', 'mcp__browser__web_search', 'web_fetch'].map(
    (name) =>
      ({
        kind: stepKind(name),
      }) as const,
  );
  assert.equal(summarizeSteps(steps), '搜索 3 次网页');
  assert.equal(stepKind('mcp__files__search'), 'other');
});

test('pending turn shows the live timer and thinking without any events', () => {
  const html = renderToStaticMarkup(
    createElement(PendingSidechatRun, { startedAt: new Date().toISOString() }),
  );
  assert.match(html, /执行中 · 0s.*思考中/);
  assert.doesNotMatch(html, /查看过程|worked-toggle/);
});

test('recover a previous turn from recorded tools after snapshot rollover', () => {
  const { steps } = recordedRunSteps([
    {
      id: 'a',
      seq: 1,
      role: 'assistant',
      origin: { kind: 'agent', id: 'a' },
      createdAt: '',
      content: ['webSearch', 'web_search', 'web_fetch'].map((name, i) => ({
        type: 'tool_call',
        name,
        callId: String(i),
      })),
    },
  ]);
  assert.equal(summarizeSteps(steps), '搜索 3 次网页');
});
