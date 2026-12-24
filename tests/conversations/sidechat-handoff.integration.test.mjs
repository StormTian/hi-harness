import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { testDirectory } from '../support/test-directory.mjs';
import { openSqliteStorage } from '../../plugins/storage/sqlite/dist/index.js';
import { createRuntimeConversationService } from '../../packages/conversations/dist/index.js';
import { compileConversationContext } from '../../packages/context/dist/index.js';
import { assembleRuntime } from '../../apps/runtime-service/dist/bootstrap/runtime.js';
import { createUnifiedOutput } from '../../apps/runtime-service/dist/bootstrap/conversations/unified-output.js';
import {
  createSidechatDispatchToolService,
  createSidechatResultDelivery,
  sidechatHandoffReminder,
} from '../../apps/runtime-service/dist/bootstrap/conversations/sidechat-dispatch-tools.js';

const owner = {
  scope: { tenantId: 'tenant', accountId: 'alice', agentId: 'default' },
  principalId: 'alice',
  requestId: 'handoff',
  traceId: 'handoff',
};
const profile = { profileId: 'codex', kind: 'codex', hostId: 'local', defaultPermission: 'auto' };

async function until(read, timeoutMs = 5000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const value = await read();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('handoff condition timed out');
}

/** Real queue, storage, dispatch tool and output channel. Only the model runtime is scripted. */
async function fixture(t, { loseFirstReceipt = false } = {}) {
  const storage = await openSqliteStorage({ dataRoot: await testDirectory('hh-handoff-') });
  // Main Chat runs call `main`. Workers always finish at once.
  const state = { main: async () => {}, stall: undefined, mainRuns: new Set() };
  let mainId;
  let bundle;
  let outputs;
  const output = (runId, text, evidenceRefs) =>
    outputs.request(
      owner,
      { content: { type: 'text', text }, reason: 'direct_reply', evidenceRefs },
      {
        origin: { conversationId: mainId, runId, trigger: { kind: 'human', messageId: runId } },
        callId: randomUUID(),
      },
    );
  const adapter = {
    capabilities: async () => ({
      kind: 'codex',
      version: 'fixture',
      supportsResume: false,
      supportsSteer: true,
      supportsCurrentRunSteer: true,
      supportsInterrupt: true,
      supportsToolBridge: true,
      promptModes: ['append'],
      enforcement: 'cooperative',
    }),
    async createSession() {
      return {
        runtimeSessionId: randomUUID(),
        nativeSessionId: randomUUID(),
        kind: 'codex',
        state: 'ready',
      };
    },
    async send(input) {
      if (input.context.owner.conversationId === mainId) state.mainRuns.add(input.runId);
      return {
        runId: input.runId,
        attemptId: input.attemptId,
        nativeRunId: randomUUID(),
        nativeSessionId: input.runtimeSessionId,
      };
    },
    async *observe(handle) {
      yield { nativeRunId: handle.nativeRunId, sequence: 1, type: 'started' };
      if (state.mainRuns.has(handle.runId)) {
        // A real model calls tools well after the queue has saved the run on its turn.
        await until(async () =>
          (await bundle.conversations.snapshot(owner, mainId)).turns.some(
            (turn) => turn.runId === handle.runId,
          ),
        );
        await state.main(handle.runId);
      }
      yield {
        nativeRunId: handle.nativeRunId,
        sequence: 2,
        type: 'text',
        text: state.workerText ?? 'Two findings.',
        mode: 'replace',
        itemId: 'answer',
      };
      yield {
        nativeRunId: handle.nativeRunId,
        sequence: 3,
        type: 'terminal',
        state: 'succeeded',
      };
    },
    reconcile: async () => ({ state: 'succeeded' }),
    steer: async () => ({ status: 'accepted' }),
    interrupt: async () => ({ status: 'accepted' }),
    closeSession: async () => {},
  };
  const runtimes = {
    list: () => [profile],
    historySources: () => [profile],
    acquire: async () => adapter,
    capabilities: adapter.capabilities,
    release: async () => {},
    close: async () => {},
    definition: async () => ({ systemPrompt: '', version: '2', tools: [] }),
    recordNativeHook: async () => {},
  };
  bundle = createRuntimeConversationService({
    storage,
    runtimes,
    runtimeProfileId: 'codex',
    pollIntervalMs: 5,
    preparationTimeoutMs: 400,
    authorizeDispatch: async () => {},
    context: {
      async compile(context, input) {
        if (input.conversation.conversationId === mainId) await state.stall;
        return compileConversationContext(context, input);
      },
    },
  });
  const { conversations, chat } = bundle;
  outputs = createUnifiedOutput({
    storage,
    conversations,
    runtimes,
    scheduler: () => undefined,
  });
  mainId = (await conversations.main(owner)).conversationId;
  const delivery = createSidechatResultDelivery({
    conversations: () => conversations,
  });
  let lose = loseFirstReceipt;
  state.attempts = 0;
  const tools = createSidechatDispatchToolService({
    historySources: (ctx) => chat.historySources(ctx),
    createDraft: chat.createHistoryDraft,
    mainConversation: chat.mainConversation,
    rename: (ctx, conversationId, name) =>
      chat.manageSidechats(ctx, { action: 'rename', conversationId, name }),
    sidechats: (ctx, page) => chat.sidechats(ctx, page),
    ...delivery,
    async getSnapshot(...args) {
      await state.beforePoll;
      return delivery.getSnapshot(...args);
    },
    async notifyMainOnComplete(ctx, done) {
      await delivery.notifyMainOnComplete(ctx, done);
      state.attempts++;
      if (!lose) return;
      lose = false;
      throw new Error('lost receipt');
    },
    pollIntervalMs: 10,
  });
  t.after(async () => {
    await outputs.close();
    await bundle.close();
    await storage.close();
  });
  const handoff = (id) => conversations.sidechatHandoff(owner, id);
  return {
    state,
    chat,
    conversations,
    output,
    handoff,
    mainId,
    async dispatch(title) {
      const result = await tools.invoke(owner, {
        name: 'sidechat_dispatch',
        callId: randomUUID(),
        runId: 'main-run',
        origin: { conversationId: mainId, runId: 'main-run', permission: 'auto' },
        input: { title, prompt: 'Review the change' },
      });
      return result.output.conversationId;
    },
    row: async (id) =>
      (await chat.sidechats(owner)).sessions.find((item) => item.conversationId === id),
    listed: async (id) =>
      (
        await tools.invoke(owner, { name: 'sidechat_list', callId: 'list', input: {} })
      ).output.threads.find((item) => item.conversationId === id),
    status: (id, status) =>
      until(async () => {
        const value = await handoff(id);
        return value?.status === status && value;
      }),
    results: async () =>
      (await conversations.snapshot(owner, mainId)).messages.filter((message) =>
        message.text.includes('sidechat-result:'),
      ),
    async ask(conversationId, text) {
      await conversations.deliver(owner, {
        conversationId,
        clientMessageId: randomUUID(),
        text,
        wake: 'now',
      });
    },
    idle: (conversationId) =>
      until(async () =>
        (await conversations.snapshot(owner, conversationId)).turns.every((turn) =>
          ['succeeded', 'failed', 'cancelled'].includes(turn.state),
        ),
      ),
  };
}
const ref = (handoff) => 'sidechat-result:' + handoff.turnId;

test('a result whose first Main Chat turn times out stays received until a later turn reports it', async (t) => {
  const f = await fixture(t);
  const stalled = Promise.withResolvers();
  t.after(() => stalled.resolve());
  f.state.stall = stalled.promise;
  const id = await f.dispatch('Review A');
  const received = await f.status(id, 'received');
  await until(async () =>
    (await f.conversations.snapshot(owner, f.mainId)).turns.some(
      (turn) => turn.reason === 'Conversation preparation timed out',
    ),
  );
  assert.equal((await f.handoff(id)).status, 'received');
  assert.deepEqual((await f.row(id)).handoff, received);
  assert.equal((await f.row(id)).autoSettled, undefined);
  assert.match(sidechatHandoffReminder(received), /cannot verify one/);

  f.state.stall = undefined;
  const worker = await f.listed(id);
  assert.equal(worker.resultRef, ref(received));
  f.state.main = (runId) => f.output(runId, 'Review A found two issues.', [worker.resultRef]);
  await f.ask(f.mainId, 'What did the review find?');
  const reported = await f.status(id, 'reported');
  assert.equal(reported.turnId, received.turnId);
  assert.equal((await f.row(id)).autoSettled, true);
  assert.equal((await f.row(id)).settledReason, 'spoken_to_main');
  // The sidebar, the sidechat and the Main Chat tool read one record.
  assert.deepEqual((await f.row(id)).handoff, reported);
  assert.deepEqual((await f.listed(id)).handoff, reported);
  assert.equal((await f.listed(id)).resultRef, undefined);
  assert.equal((await f.results()).length, 1);

  // A follow-up question is a newer turn, so the old report no longer settles the sidechat.
  await f.ask(id, 'Did you report back?');
  await f.idle(id);
  assert.equal((await f.row(id)).autoSettled, undefined);
  assert.deepEqual((await f.row(id)).handoff, reported);
  const reminder = sidechatHandoffReminder(reported);
  assert.ok(reminder.includes(reported.reportedAt));
  assert.ok(!reminder.includes('found two issues'));
});

test('the receiving turn can report a result with its exact reference', async (t) => {
  const f = await fixture(t);
  f.state.main = async (runId) => {
    const [message] = await f.results();
    const citation = message.text.match(/sidechat-result:[^"]+/)[0];
    await f.output(runId, 'The review found two issues.', [citation]);
  };
  const id = await f.dispatch('Review A');
  await f.status(id, 'reported');
  assert.equal((await f.row(id)).autoSettled, true);
});

test('an output that may answer a question added to the same turn needs a reference', async (t) => {
  const f = await fixture(t);
  let runId;
  let asked = false;
  f.state.main = async (id) => {
    runId = id;
    await until(() => asked);
    await f.output(runId, 'Your next meeting is at three.');
  };
  const id = await f.dispatch('Review A');
  await until(() => runId);
  await f.ask(f.mainId, 'When is my next meeting?');
  const { messages, turns } = await f.conversations.snapshot(owner, f.mainId);
  assert.equal(turns.length, 1);
  assert.equal(messages.at(-1).steering.receipt.status, 'accepted');
  asked = true;
  await f.idle(f.mainId);
  const received = await f.handoff(id);
  assert.equal(received.status, 'received');

  await f.output(runId, 'Review A found two issues.', [ref(received)]);
  await f.status(id, 'reported');
});

test('mentions, duplicate titles and unknown references cannot settle a result', async (t) => {
  const f = await fixture(t);
  const first = await f.dispatch('Review A');
  const second = await f.dispatch('Review A');
  const { turnId } = await f.status(first, 'received');
  await f.status(second, 'received');
  await f.idle(f.mainId);

  f.state.main = (runId) =>
    f.output(runId, `I am still waiting for Review A (${first}).`, ['sidechat-result:missing']);
  await f.ask(f.mainId, 'Any news?');
  await f.idle(f.mainId);
  assert.equal((await f.row(first)).autoSettled, undefined);
  assert.equal((await f.row(second)).autoSettled, undefined);

  f.state.main = (runId) => f.output(runId, 'Review A is done.', [ref({ turnId })]);
  await f.ask(f.mainId, 'And now?');
  await f.status(first, 'reported');
  assert.equal((await f.row(first)).autoSettled, true);
  assert.equal((await f.row(second)).autoSettled, undefined);
  assert.equal((await f.handoff(second)).status, 'received');
});

test('a lost delivery receipt does not send the result to Main Chat twice', async (t) => {
  const f = await fixture(t, { loseFirstReceipt: true });
  const id = await f.dispatch('Review A');
  await f.status(id, 'received');
  await until(() => f.state.attempts === 2);
  assert.equal((await f.results()).length, 1);
});

test('an undelivered result is pending, and an ordinary sidechat has no handoff', async (t) => {
  const f = await fixture(t);
  const draft = await f.chat.createHistoryDraft(owner, 'codex', randomUUID());
  await f.ask(draft.conversationId, 'Explain this error');
  await f.idle(draft.conversationId);
  assert.equal(await f.handoff(draft.conversationId), undefined);
  assert.equal((await f.row(draft.conversationId)).handoff, undefined);

  const worker = await f.chat.createHistoryDraft(owner, 'codex', randomUUID());
  await f.conversations.deliver(owner, {
    conversationId: worker.conversationId,
    clientMessageId: randomUUID(),
    text: 'Review',
    wake: 'now',
    steer: false,
    sidechatDispatch: true,
  });
  const pending = await f.handoff(worker.conversationId);
  assert.deepEqual(pending, { status: 'pending' });
  assert.match(sidechatHandoffReminder(pending), /cannot verify/);

  const other = { ...owner, scope: { ...owner.scope, accountId: 'bob' }, principalId: 'bob' };
  assert.equal(await f.conversations.sidechatHandoff(other, worker.conversationId), undefined);
});

const codexAppServer = String.raw`
import { appendFileSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
const [log, rollout] = process.argv.slice(2);
const send = (frame) => console.log(JSON.stringify(frame));
let turns = 0;
createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method, params } = JSON.parse(line);
  const reply = (result) => send({ id, result });
  if (method === 'initialize') reply({ userAgent: 'codex/0.175.0' });
  else if (method === 'config/read') reply({ config: {} });
  else if (method?.startsWith('thread/')) {
    // Resuming reads the saved tool declarations from the native session file.
    if (method === 'thread/start')
      writeFileSync(rollout, JSON.stringify({
        type: 'session_meta',
        payload: { id: 'thread', dynamic_tools: params.dynamicTools },
      }) + '\n');
    reply({ thread: { id: 'thread', cwd: process.cwd(), path: rollout, status: { type: 'idle' }, turns: [] } });
  }
  else if (method === 'turn/start') {
    const turn = 'turn-' + ++turns;
    const { threadId } = params;
    appendFileSync(log, JSON.stringify(params.input) + '\n');
    reply({ turn: { id: turn } });
    send({ method: 'turn/started', params: { threadId, turn: { id: turn } } });
    send({ method: 'item/completed', params: { threadId, turnId: turn, item: { id: turn, type: 'agentMessage', text: 'Two findings.' } } });
    send({ method: 'turn/completed', params: { threadId, turn: { id: turn, status: 'completed' } } });
  } else if (id !== undefined) reply({});
});
`;

test('the assembled runtime tells a dispatched sidechat what is recorded about its result', async (t) => {
  const root = await testDirectory('hh-handoff-runtime-');
  const script = join(root, 'codex.mjs');
  const log = join(root, 'inputs.jsonl');
  const runtimeFile = join(root, 'runtimes.json');
  await writeFile(script, codexAppServer);
  await writeFile(log, '');
  await writeFile(
    runtimeFile,
    JSON.stringify({
      profiles: [
        {
          profileId: 'codex',
          kind: 'codex',
          cwd: root,
          codexHome: root,
          scope: owner.scope,
          command: process.execPath,
          commandArgs: [script, log, join(root, 'rollout.jsonl')],
        },
      ],
    }),
  );
  const storage = await openSqliteStorage({ dataRoot: root });
  const assembled = await assembleRuntime(storage, owner, runtimeFile, { storage });
  t.after(async () => {
    await assembled.close();
    await storage.close();
  });
  const { queue, conversations: chat } = assembled;
  await queue.resume(owner);
  const { conversationId } = await chat.createHistoryDraft(owner, 'codex', randomUUID());
  await chat.manageSidechats(owner, { action: 'rename', conversationId, name: 'Review A' });
  const ask = async (text, dispatch = false) => {
    const input = { conversationId, clientMessageId: randomUUID(), text };
    if (dispatch)
      await queue.deliver(owner, { ...input, wake: 'now', steer: false, sidechatDispatch: true });
    else await chat.append(owner, input, 'receipt');
    const line = await until(
      async () => (await readFile(log, 'utf8')).split('\n').find((item) => item.includes(text)),
      15_000,
    );
    return until(async () => {
      const turn = (await queue.snapshot(owner, conversationId)).turns.at(-1);
      return turn.state === 'succeeded' && { line, turnId: turn.turnId };
    });
  };
  const opening = await ask('Review the change', true);
  assert.doesNotMatch(opening.line, /Handoff status/);
  const result = await queue.dispatchedSidechatResult(owner, conversationId);
  assert.equal(result.turnId, opening.turnId);
  assert.equal(result.replyText, 'Two findings.');
  assert.match((await ask('Is it reported?')).line, /cannot verify that the main chat received it/);

  await queue.deliver(owner, {
    conversationId: (await queue.main(owner)).conversationId,
    clientMessageId: ref(opening),
    text: 'Private main chat text',
    wake: 'next',
    sidechatResult: { conversationId, turnId: opening.turnId },
  });
  const { line } = await ask('And now?');
  assert.match(line, /The main chat received the result/);
  assert.match(line, /No report of that result by the main chat is recorded/);
  assert.doesNotMatch(line, /Private main chat text/);
});

test('an unrelated output in the receiving turn is not a report', async (t) => {
  const f = await fixture(t);
  f.state.main = (runId) => f.output(runId, 'Still waiting for Review A.');
  const id = await f.dispatch('Review A');
  await until(async () => (await f.handoff(id))?.turnId);
  await f.idle(f.mainId);
  const row = await f.row(id);
  t.diagnostic('uncited status: ' + row.handoff.status + ', settled: ' + row.autoSettled);
  assert.equal(row.handoff.status, 'received');
  assert.equal(row.autoSettled, undefined);
});

test('a follow-up before the first poll never replaces the dispatched result', async (t) => {
  const f = await fixture(t);
  const gate = Promise.withResolvers();
  f.state.beforePoll = gate.promise;
  t.after(() => gate.resolve());
  const id = await f.dispatch('Review A');
  await f.idle(id);
  const original = (await f.conversations.snapshot(owner, id)).turns[0];
  f.state.workerText = 'PRIVATE FOLLOW-UP';
  await f.ask(id, 'Unrelated follow-up');
  await f.idle(id);
  gate.resolve();
  const received = await f.status(id, 'received');
  const results = await f.results();
  assert.equal(results.length, 1);
  t.diagnostic(
    'original turn: ' +
      (received.turnId === original.turnId) +
      ', included follow-up: ' +
      results[0].text.includes('PRIVATE FOLLOW-UP'),
  );
  assert.equal(received.turnId, original.turnId);
  assert.match(results[0].text, /Two findings/);
  assert.doesNotMatch(results[0].text, /PRIVATE FOLLOW-UP/);
});

test('only the dispatched turn may commit a receipt and only in Main Chat', async (t) => {
  const f = await fixture(t);
  const { conversationId } = await f.chat.createHistoryDraft(owner, 'codex', randomUUID());
  const first = await f.conversations.deliver(owner, {
    conversationId,
    clientMessageId: randomUUID(),
    text: 'Review',
    wake: 'now',
    steer: false,
    sidechatDispatch: true,
  });
  await f.idle(conversationId);
  await f.ask(conversationId, 'Unrelated question');
  await f.idle(conversationId);
  const followUp = (await f.conversations.snapshot(owner, conversationId)).turns.at(-1);
  const deliver = (target, turn) =>
    f.conversations.deliver(owner, {
      conversationId: target,
      clientMessageId: ref(turn),
      text: 'wrong result',
      displayText: '',
      wake: 'next',
      sidechatResult: { conversationId, turnId: turn.turnId },
    });
  await assert.rejects(deliver(f.mainId, followUp), { code: 'invalid_request' });
  await assert.rejects(deliver(conversationId, first.turn), { code: 'invalid_request' });
  assert.equal((await f.handoff(conversationId)).status, 'pending');
  assert.ok(
    !(await f.conversations.snapshot(owner, f.mainId)).messages.some(
      (m) => m.text === 'wrong result',
    ),
  );
});
