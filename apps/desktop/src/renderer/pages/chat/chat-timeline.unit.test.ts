import assert from 'node:assert/strict';
import test from 'node:test';
import type { ChatMessage, ConversationRunSummary } from '@hi-harness/contracts';
import {
  assistantRepliesByRun,
  chatNavigationTurns,
  unreadQuestion,
  retainOpeningPage,
  chatTimeline,
  mergeSubmissions,
  sidechatDisplayMessages,
  sidechatRunPresentation,
} from './chat-timeline.js';

const at = '2026-11-10T20:04:00+08:00';
const message = (id: string, fields: Partial<ChatMessage> = {}): ChatMessage => ({
  id,
  role: 'assistant',
  text: id,
  createdAt: at,
  ...fields,
});
const mainRun: ConversationRunSummary = {
  runId: 'main-run',
  sessionId: 'main-session',
  trigger: { kind: 'session', conversationId: 'goal-chat', runId: 'goal-run', summary: 'Update' },
  status: 'succeeded',
  startedAt: at,
  toolCalls: 1,
  failedToolCalls: 0,
};
const reply = (id: string) =>
  message(id, {
    source: { kind: 'speak', conversationId: 'main-chat', runId: mainRun.runId },
  });

test('run previews use the last visible reply of the originating run', () => {
  const messages = [
    message('prompt', { role: 'user', runId: 'a' }),
    message('working', { runId: 'a' }),
    message('final', { runId: 'a' }),
    message('internal', { runId: 'a', origin: 'platform' }),
    message('question', { runId: 'a', userInputRequest: { runId: 'a', requestId: 'q' } }),
    message('prompt only', { role: 'user', runId: 'b' }),
    message('unlinked'),
    { ...reply('spoken'), runId: 'delivery' },
  ];
  assert.deepEqual(
    [...assistantRepliesByRun(messages.map((message) => ({ message })))],
    [
      ['a', 'final'],
      [mainRun.runId, 'spoken'],
    ],
  );
});

test('native history matches partially linked messages within the current question', () => {
  const question = (id: string, runId?: string) =>
    message(id, { role: 'user', ...(runId ? { runId } : {}) });
  const turns = chatNavigationTurns(
    [
      question('unanswered'),
      question('q1', 'r1'),
      message('commentary', { runId: 'r1' }),
      message('native-final'),
      question('q2'),
      message('delayed-r1', { runId: 'r1' }),
      message('local-r2', { runId: 'r2' }),
      message('other-run', { runId: 'r3' }),
      question('q3'),
      message('native-only'),
    ],
    [],
    'history',
  );
  assert.deepEqual(
    turns.map((turn) => [turn.id, turn.reply?.id]),
    [
      ['unanswered', undefined],
      ['q1', 'delayed-r1'],
      ['q2', 'local-r2'],
      ['q3', 'native-only'],
    ],
  );
  assert.equal(
    chatNavigationTurns([question('q1', 'r1'), message('native-final')], [], 'history')[0]?.reply
      ?.id,
    'native-final',
  );
});

test('an accepted follow-up gets the later reply in the same run', () => {
  const q1 = message('q1', { role: 'user', runId: 'r1' });
  const followUp = message('follow-up', {
    role: 'user',
    runId: 'r1',
    steering: { runId: 'r1', receipt: { status: 'accepted' } },
  });
  const turns = chatNavigationTurns(
    [q1, message('first', { runId: 'r1' }), followUp, message('second', { runId: 'r1' })],
    [],
    'main',
  );
  assert.deepEqual(
    turns.map((turn) => turn.reply?.id),
    ['first', 'second'],
  );
});

test('held events and silent completed background work stay out of the chat timeline', () => {
  const held = message('held', {
    source: { kind: 'event', conversationId: '', runId: '', batchId: 'held-batch' },
  });
  const done = message('done', { origin: 'event', runId: 'silent-run' });
  const active = message('active', { origin: 'event', runId: 'active-run' });
  const spoken = message('spoken', { origin: 'event', runId: mainRun.runId });
  const runs: ConversationRunSummary[] = [
    { ...mainRun, runId: 'silent-run', trigger: { kind: 'event', sourceId: 'done', summary: '' } },
    {
      ...mainRun,
      runId: 'active-run',
      status: 'running',
      trigger: { kind: 'event', sourceId: 'active', summary: '' },
    },
    mainRun,
  ];
  const response = reply('reply');
  const { rows } = chatTimeline([held, done, active, spoken, response], runs, 'main');
  assert.deepEqual(
    rows.map(({ message }) => message.id),
    ['active', 'spoken', 'reply'],
  );
});

test('sidechats hide native Codex and Archive context while preserving visible markup', () => {
  const codex = message('codex', {
    role: 'user',
    text: [
      '# AGENTS.md instructions for /workspace',
      '<INSTRUCTIONS>repo rules</INSTRUCTIONS>',
      '<environment_context><cwd>/workspace</cwd></environment_context>',
      '<guardian_tool_descriptions>tool context</guardian_tool_descriptions>',
      '<external_codex_apps_open_page>page</external_codex_apps_open_page>',
      '<external_codex_apps_selected_page_part_1_of_1>selection</external_codex_apps_selected_page_part_1_of_1>',
      '<in-app-browser-context>browser</in-app-browser-context>',
      '<external_browser_tabs>tabs</external_browser_tabs>',
      '帮我检查代码',
    ].join('\n'),
  });
  const archive = message('archive', {
    role: 'user',
    text: '<resource_context><hi_resource id="example" /><content_retrieval>internal</content_retrieval><rules>internal</rules></resource_context>\n总结这份文档',
  });
  const markup = message('markup', { text: '<rules>用户正文</rules>\n<div>示例</div>' });
  assert.deepEqual(
    sidechatDisplayMessages([codex, archive, markup]).map(({ text }) => text),
    ['帮我检查代码', '总结这份文档', markup.text],
  );
});

test('an event marker cannot hide tool failures when no summary renders', () => {
  const run = { ...mainRun, status: 'running', failedToolCalls: 1 } as const;
  const event = message('event', { origin: 'event', runId: run.runId });
  const answer = message('answer', { runId: run.runId });
  function present(messages: ChatMessage[]) {
    const { rows } = chatTimeline(messages, [run], 'history');
    assert.equal(rows[0]?.message, event);
    return sidechatRunPresentation(rows, [run], run);
  }
  const markerOnly = present([event]);
  assert.equal(markerOnly.sidechatRunRows.size, 0);
  assert.equal(markerOnly.failedTools, 1);
  const withAnswer = present([event, answer]);
  assert.equal(withAnswer.sidechatRunRows.get(answer), run);
  assert.equal(withAnswer.failedTools, 0);
});

test('anchor work after the triggering user even before a reply or a run ID arrives on the message', () => {
  const run = { ...mainRun, trigger: { kind: 'human', messageId: 'q' } } as const;
  const question = message('q', { role: 'user' });
  const steer = message('follow-up', { role: 'user', runId: run.runId });
  const answer = message('answer', { runId: run.runId });
  for (const messages of [[question], [question, steer, answer]]) {
    const { rows } = chatTimeline(messages, [run], 'history');
    const { sidechatRunRows } = sidechatRunPresentation(rows, [run], run);
    assert.deepEqual([...sidechatRunRows], [[question, run]]);
  }
});

test('a submitted or queued second turn owns a pending feed until its run arrives', () => {
  const old = { ...mainRun, trigger: { kind: 'human', messageId: 'first' } } as const;
  const first = message('first', { role: 'user' });
  const next = message('second', { role: 'user', clientMessageId: 'local' });
  const { rows } = chatTimeline(
    [first, message('reply', { runId: old.runId }), next],
    [old],
    'history',
  );
  for (const pending of [
    { submittedId: 'local' },
    { status: 'queued', turnMessageId: next.id },
    { status: 'starting' },
  ] as const) {
    const result = sidechatRunPresentation(rows, [old], old, pending);
    assert.equal(result.pendingMessage, next);
    assert.deepEqual([...result.sidechatRunRows], [[first, old]]);
    assert.equal(result.hasCurrentFeed, true);
  }
  assert.equal(sidechatRunPresentation(rows, [old], old).pendingMessage, undefined);
  const run = {
    ...old,
    runId: 'new',
    status: 'starting',
    trigger: { kind: 'human', messageId: next.id },
  } as const;
  const ready = sidechatRunPresentation(rows, [old, run], run, { submittedId: 'local' });
  assert.equal(ready.pendingMessage, undefined);
  assert.equal(ready.sidechatRunRows.get(next), run);
});

test('unread sidechats open at the first new question, including a previously seen question with a new answer', () => {
  const messages = [
    message('q1', { role: 'user' }),
    message('a1'),
    message('q2', { role: 'user' }),
    message('a2'),
    message('q3', { role: 'user' }),
    message('a3'),
  ];
  const chat = { messages, turnMessageId: 'q3', hasEarlier: true };
  assert.equal(unreadQuestion(chat, messages[1]), 'q2');
  assert.equal(unreadQuestion(chat, messages[2]), 'q2');
  assert.equal(unreadQuestion(chat, messages[5]), undefined);
  assert.equal(unreadQuestion(chat, undefined), 'q3');
  assert.equal(unreadQuestion({ ...chat, messages: messages.slice(3) }, messages[1]), null);
  assert.equal(unreadQuestion({ ...chat, turnMessageId: 'missing' }, undefined), null);
  assert.equal(unreadQuestion({ ...chat, hasEarlier: false }, message('missing')), undefined);
  assert.equal(unreadQuestion({ messages }, undefined), undefined);
});

test('a verified question replaces its native echo when only the answer is new', () => {
  const question = message('local', { role: 'user', runId: 'r' });
  const chat = { messages: [question, message('reply', { runId: 'r' })] };
  assert.equal(unreadQuestion(chat, { ...question, id: 'native:q' }), 'local');
});

test('live updates retain a question from a short older page without duplicating the overlap', () => {
  const opening = {
    conversationId: 'side',
    profileId: 'p',
    kind: 'codex',
    nativeSessionId: 's',
    status: 'succeeded',
    events: [],
    canSend: true,
    messages: [message('q', { role: 'user' }), message('a')],
  } as const;
  const next = {
    ...opening,
    events: [],
    hasEarlier: true,
    messages: [message('a', { text: 'updated' }), message('next')],
  };
  const result = retainOpeningPage(
    { ...next, hasEarlier: false, messages: [...opening.messages] },
    next,
  );
  assert.deepEqual(
    result.messages.map((m) => m.text),
    ['q', 'updated', 'next'],
  );
  assert.equal(result.hasEarlier, false);
});

test('failed and uncertain submissions stay at their original boundary across refreshes', () => {
  const local = (
    id: string,
    status: 'desktop.chat.sendRateLimited' | 'desktop.chat.deliveryUnconfirmed',
  ) => ({
    conversationId: 'main',
    clientMessageId: id,
    afterId: 'previous',
    message: message(id, { role: 'user', clientMessageId: id }),
    status,
  });
  const failed = local('first', 'desktop.chat.sendRateLimited');
  const uncertain = local('second', 'desktop.chat.deliveryUnconfirmed');
  const other = { ...uncertain, conversationId: 'other' };
  const submitted = [failed, uncertain, other];
  const later = [message('question', { role: 'user' }), message('reply')];
  const history = [message('previous'), ...later];
  const result = mergeSubmissions(history, 'main', submitted);
  assert.deepEqual(result.messages, [history[0], failed.message, uncertain.message, ...later]);
  assert.equal(result.remaining, submitted);
  const confirmed = message('server', { role: 'user', clientMessageId: 'second' });
  const synced = mergeSubmissions([...history, confirmed], 'main', result.remaining);
  assert.deepEqual(synced.messages, [history[0], failed.message, ...later, confirmed]);
  assert.deepEqual(synced.remaining, [failed, other]);
  assert.deepEqual(mergeSubmissions(later, 'main', synced.remaining).messages, [
    failed.message,
    ...later,
  ]);
});

test('a synced plugin command retains progress until its operation completes', () => {
  const command = message('stored', { role: 'user', clientMessageId: 'command' });
  const entry = {
    conversationId: 'main',
    clientMessageId: 'command',
    message: command,
    status: { pluginProgress: 'plugins.installing' as const },
  };
  const progress = mergeSubmissions([command], 'main', [entry]);
  assert.deepEqual(progress.messages, [command]);
  assert.deepEqual(progress.remaining, [entry]);
  const failed = { ...entry, status: { pluginError: 'desktop.chat.pluginCommandError' as const } };
  assert.deepEqual(mergeSubmissions([command], 'main', [failed]).remaining, [failed]);
  assert.deepEqual(
    mergeSubmissions([command], 'main', [{ ...entry, status: undefined }]).remaining,
    [],
  );
});
