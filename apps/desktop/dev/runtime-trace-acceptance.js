import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { DeveloperTools } from '../src/renderer/pages/diagnostics/developer-tools';
import { client } from '../src/renderer/host/chat-client';
import { hhColors } from '@hi-harness/design-tokens';
import { sumUsageTotals } from '@hi-harness/model-usage/totals';
import '../src/renderer/app/styles.css';
for (const [key, value] of Object.entries(hhColors))
  document.documentElement.style.setProperty(`--${key}`, value);
let requests = 0;
let fail = false;
const startTime = Date.now();
const span = (spanId, parentId, name, offset, duration, status = 1) => ({
  traceId: 'trace-acceptance',
  spanId,
  ...(parentId ? { parentId } : {}),
  name,
  startTime: startTime + offset,
  duration,
  status,
  attributes: { 'hh.tool.call.id': 'fixture-call' },
});
const traces = [
  {
    traceId: 'trace-acceptance',
    startTime,
    duration: 1200,
    roots: ['turn', 'orphan'],
    spans: [
      span('turn', null, 'conversation.turn', 0, 1200),
      span('compile', 'turn', 'conversation.context.compile', 0, 180),
      span('submit', 'turn', 'conversation.execution.submit', 180, 1020),
      span('run', 'submit', 'harness.run', 200, 1000),
      span('tool-ok', 'run', 'harness.tool', 300, 220),
      span('tool-error', 'run', 'harness.tool', 700, 160, 2),
      span('orphan', 'evicted-parent', 'harness.hook.run.after', 1100, 100),
    ],
  },
];
if (!new URLSearchParams(location.search).has('live'))
  client.listDebugTraces = async () => {
    requests++;
    if (fail) throw new Error('fixture');
    return traces;
  };
window.traceAcceptance = {
  requests: () => requests,
  fail: (value) => {
    fail = value;
  },
};
let enabled = false;
const total = {
  calls: 1,
  usageCalls: 1,
  cacheCalls: 1,
  inputTokens: 2300,
  outputTokens: 300,
  totalTokens: 2600,
  cachedInputTokens: 900,
  cacheWriteTokens: null,
  reasoningOutputTokens: null,
  cacheEligibleInputTokens: 2300,
  cacheHitRate: 900 / 2300,
};
const capture = {
  id: '02ad0000-0000-4000-b000-000000000000',
  capturedAt: new Date().toISOString(),
  source: 'hh_input',
  sections: [{ name: 'instruction', bytes: 24 }],
};
const largePrompt = new URLSearchParams(location.search).has('large-prompt');
const wireContent = {
  messages: JSON.stringify([
    { role: 'system', content: 'Synthetic system instruction.' },
    {
      role: 'user',
      content: largePrompt
        ? 'Synthetic large prompt 中文 with repeated text.\n'.repeat(4900)
        : 'Synthetic user message.',
    },
    { role: 'tool', content: 'Synthetic tool result.', tool_call_id: 'fixture-tool' },
  ]),
  tools: JSON.stringify([{ type: 'function', function: { name: 'fixture_lookup' } }]),
};
const wireCapture = {
  ...capture,
  id: '02ad0000-0000-4000-b000-000000000002',
  source: 'provider_request',
  capturedAt: capture.capturedAt.replace(/\.\d{3}Z$/, '.487Z'),
  sections: Object.entries(wireContent).map(([name, value]) => ({
    name,
    bytes: new TextEncoder().encode(value).length,
  })),
};
const initialWireContent = {
  messages: JSON.stringify([
    { role: 'user', content: 'Synthetic first request before the tool call.' },
  ]),
  tools: wireContent.tools,
};
const initialWireCapture = {
  ...wireCapture,
  id: '02ad0000-0000-4000-b000-000000000004',
  capturedAt: wireCapture.capturedAt.replace(/\.\d{3}Z$/, '.000Z'),
  sections: Object.entries(initialWireContent).map(([name, value]) => ({
    name,
    bytes: value.length,
  })),
};
const modelReplies = [
  {
    choices: [
      {
        index: 0,
        text: 'Checking tasks.',
        toolCalls: [{ id: 'fixture-tool', name: 'search_updates', arguments: '{"limit":1}' }],
      },
    ],
  },
  { choices: [{ index: 0, text: 'Synthetic final result after reading the tool result.' }] },
];
const modelCalls = [initialWireCapture, wireCapture].map((input, index) => {
  const id =
    index === 0 ? '02ad0000-0000-4000-b000-000000000007' : '02ad0000-0000-4000-b000-000000000008';
  return {
    id: input.id,
    capturedAt: input.capturedAt,
    finishedAt: input.capturedAt,
    httpStatus: 200,
    status: 'completed',
    finishReason: index ? 'stop' : 'tool_calls',
    usage: index
      ? { inputTokens: 1300, outputTokens: 200, cachedInputTokens: 850 }
      : { inputTokens: 1000, outputTokens: 100, cachedInputTokens: 50 },
    response: {
      id,
      capturedAt: input.capturedAt,
      source: 'provider_response',
      sections: [{ name: 'modelOutput', bytes: JSON.stringify(modelReplies[index]).length }],
    },
  };
});
const decisionContent = {
  messages: JSON.stringify([{ role: 'user', content: 'Synthetic event context for review.' }]),
  response_format: JSON.stringify({
    type: 'questions',
    questions: {
      q0: {
        type: 'choice',
        instructions: 'Synthetic decision prompt.\nRead the event before choosing.',
        criteria: {
          record: 'Only record this synthetic event.',
          do: 'Send it to the matching synthetic session.',
        },
      },
      q1: {
        type: 'choice',
        instructions: 'Review the second item.',
        criteria: { record: 'Keep it.' },
      },
    },
  }),
};
const decisionCapture = {
  ...capture,
  id: '02ad0000-0000-4000-b000-000000000001',
  source: 'model_request',
  sections: Object.entries(decisionContent).map(([name, value]) => ({ name, bytes: value.length })),
};
const memoryContent = {
  messages: JSON.stringify([
    { role: 'user', content: 'Synthetic memory request with full input.' },
  ]),
  modelOutput:
    '```json\n{"memories":[{"title":"Synthetic generated memory","summary":"A local fixture only."} ]}\n```',
};
const memoryCapture = {
  ...capture,
  id: '02ad0000-0000-4000-b000-000000000003',
  source: 'model_request',
  sections: Object.entries(memoryContent).map(([name, value]) => ({ name, bytes: value.length })),
};
const decisionTotals = sumUsageTotals([total, total]);
const conversationId = 'd0560000-0000-4000-b000-000000000000';
const chatOperation = {
  sessionId: conversationId,
  scenario: 'main_chat',
  stage: 'main_chat',
  title: '示例会话',
  trigger: { kind: 'human', summary: '请查一下本周的同步进度' },
  id: 'run:fixture',
  occurredAt: capture.capturedAt,
  model: 'codex',
  provider: 'fixture',
  usage: total,
  prompts: [],
};
const decisionOperation = {
  ...chatOperation,
  id: 'decision:captured',
  model: 'jev',
  sessionId: 'fixture-events',
  scenario: 'event_decision',
  stage: 'event_decision',
  title: '事件判断',
  trigger: undefined,
};
if (!new URLSearchParams(location.search).has('live')) {
  client.modelUsage = async (query) => ({
    query,
    totals: sumUsageTotals([total, decisionTotals, total]),
    days: [],
    scenarios: [
      { scenario: 'main_chat', totals: total },
      { scenario: 'event_decision', totals: decisionTotals },
      { scenario: 'memory_generation', totals: total },
    ],
    groups: [
      {
        stage: 'main_chat',
        scenario: 'main_chat',
        sessionId: 'd0560000-0000-4000-b000-000000000000',
        title: '示例会话',
        model: 'codex',
        provider: 'fixture',
        totals: total,
      },
      {
        stage: 'event_decision',
        scenario: 'event_decision',
        sessionId: 'fixture-events',
        title: '事件判断',
        model: 'jev',
        provider: 'fixture',
        totals: decisionTotals,
      },
      {
        stage: 'memory_generation',
        scenario: 'memory_generation',
        sessionId: 'fixture-memory',
        title: '记忆生成',
        model: 'account-fixture',
        provider: 'fixture',
        totals: total,
      },
    ],
  });
  client.promptCaptureSettings = async (value) => {
    if (value !== undefined) enabled = value;
    return { enabled, retentionDays: 7, maxTotalBytes: 8388608, maxCaptureBytes: 262144 };
  };
  client.modelUsageOperations = async ({ stage, sessionId }) => ({
    hasMore: false,
    items: [
      { ...chatOperation, calls: modelCalls, prompts: [wireCapture, initialWireCapture, capture] },
      {
        ...decisionOperation,
        id: 'decision:without-capture',
        occurredAt: new Date(Date.parse(capture.capturedAt) - 1000).toISOString(),
      },
      { ...decisionOperation, prompts: [decisionCapture] },
      {
        ...chatOperation,
        id: 'memory:fixture',
        model: 'account-fixture',
        sessionId: 'fixture-memory',
        scenario: 'memory_generation',
        stage: 'memory_generation',
        title: '记忆生成',
        trigger: undefined,
        prompts: [memoryCapture],
      },
    ].filter(
      (item) => (!stage || item.stage === stage) && (!sessionId || item.sessionId === sessionId),
    ),
  });
  client.run = async (id, runId) => {
    const at = (ms) => new Date(Date.parse(initialWireCapture.capturedAt) + ms).toISOString();
    return {
      runId,
      conversationId: id,
      sessionId: id,
      trigger: { kind: 'human', messageId: 'user-fixture' },
      status: 'succeeded',
      startedAt: at(-500),
      endedAt: at(500),
      messages: [
        {
          id: 'user-fixture',
          createdAt: at(-500),
          role: 'user',
          origin: { kind: 'human', id: 'fixture' },
          content: [{ type: 'text', text: chatOperation.trigger.summary }],
        },
        {
          id: 'tool-call-fixture',
          createdAt: at(100),
          role: 'assistant',
          origin: { kind: 'agent', id: 'fixture' },
          content: [{ type: 'tool_call', callId: 'fixture-tool', name: 'search_updates' }],
        },
        {
          id: 'tool-result-fixture',
          createdAt: at(200),
          role: 'tool',
          origin: { kind: 'tool', id: 'fixture' },
          content: [
            { type: 'tool_result', callId: 'fixture-tool', name: 'search_updates', isError: false },
          ],
        },
      ],
    };
  };
  client.capturedPrompt = async (id) => {
    const index = modelCalls.findIndex((call) => call.response.id === id);
    if (index !== -1) {
      const call = modelCalls[index];
      return {
        ...call.response,
        observationId: call.id,
        content: { modelOutput: JSON.stringify(modelReplies[index]) },
      };
    }
    if (id === memoryCapture.id)
      return { ...memoryCapture, observationId: 'memory:fixture', content: memoryContent };
    if (id === initialWireCapture.id)
      return {
        ...initialWireCapture,
        observationId: chatOperation.id,
        content: initialWireContent,
      };
    if (id === wireCapture.id)
      return { ...wireCapture, observationId: chatOperation.id, content: wireContent };
    return id === decisionCapture.id
      ? {
          ...decisionCapture,
          observationId: decisionOperation.id,
          content: decisionContent,
        }
      : {
          ...capture,
          observationId: chatOperation.id,
          content: { instruction: 'Synthetic prompt input.' },
        };
  };
}
function Preview() {
  const [open, setOpen] = useState(false);
  return React.createElement(
    React.Fragment,
    null,
    React.createElement('button', { onClick: () => setOpen(true) }, '打开开发者工具'),
    React.createElement('input', { 'aria-label': '主页面输入' }),
    open && React.createElement(DeveloperTools, { onClose: () => setOpen(false) }),
  );
}
createRoot(document.getElementById('root')).render(React.createElement(Preview));
