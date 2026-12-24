import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Harness } from '@hi-harness/harness-adapter';
import { PiRpc } from '../dist/adapters/pi-rpc.js';
import { PiDriver } from '@hi-harness/harness-driver-pi';
import { piCli as cli } from '../../../tests/fixtures/pi-cli.mjs';
test('Pi passes exact host context and tools, and blocks an unapproved file write', async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), 'hh-pi-test-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  await writeFile(join(cwd, 'AGENTS.md'), 'UNRELATED LOCAL INSTRUCTIONS');
  const requests = [];
  const apiKey = '!opaque-$literal-value';
  const authorization = [];
  const server = createServer(async (req, res) => {
    authorization.push(req.headers.authorization);
    let text = '';
    for await (const chunk of req) text += chunk;
    const body = JSON.parse(text);
    requests.push(body);
    const call =
      requests.length === 1
        ? { name: 'probe', arguments: '{}' }
        : requests.length === 2
          ? {
              name: 'write',
              arguments: JSON.stringify({ path: 'denied.txt', content: 'must not exist' }),
            }
          : undefined;
    const chunk = {
      id: 'response-' + requests.length,
      object: 'chat.completion.chunk',
      created: 1,
      model: 'probe-model',
      choices: [
        {
          index: 0,
          delta: call
            ? {
                role: 'assistant',
                tool_calls: [
                  { index: 0, id: 'call-' + requests.length, type: 'function', function: call },
                ],
              }
            : { role: 'assistant', content: 'done' },
          finish_reason: null,
        },
      ],
    };
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('data: ' + JSON.stringify(chunk) + '\n\n');
    res.write(
      'data: ' +
        JSON.stringify({
          ...chunk,
          choices: [{ index: 0, delta: {}, finish_reason: call ? 'tool_calls' : 'stop' }],
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
        }) +
        '\n\n',
    );
    res.end('data: [DONE]\n\n');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const model = {
    apiKey,
    id: 'probe-model',
    provider: 'hh-test',
    protocol: 'chat-completions',
    baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
  };
  const sdk = new Harness(new PiDriver({ ...cli, cwd, customModels: [model] }));
  t.after(() => sdk.dispose());
  let toolCalls = 0;
  sdk.mount({
    id: 'host',
    version: '1',
    systemPrompt: 'EXACT HOST PROMPT',
    tools: [
      {
        name: 'probe',
        description: 'Return the marker',
        inputSchema: { type: 'object', properties: {} },
        execute: async () => {
          toolCalls++;
          return { marker: 'from-host' };
        },
      },
    ],
  });
  const session = await sdk.createConversation({
    model: { id: model.id, provider: model.provider },
    permission: 'ask',
  });
  const ephemeral = await sdk.describeActions({ nativeSessionId: session.nativeId });
  assert.equal(ephemeral.actions.forkConversation.available, false);
  assert.equal(ephemeral.actions.forkConversation.reasons[0].kind, 'unsupported');
  const controller = new AbortController();
  const cancelled = sdk.startRun(session.id, 'Cancel before inference.', {
    signal: controller.signal,
  });
  await cancelled.accepted;
  controller.abort();
  assert.equal((await cancelled.result).status, 'cancelled');
  assert.equal(requests.length, 0, 'cancel during preflight must not start model inference');
  const run = sdk.startRun(session.id, 'Call probe, then write a file.');
  const events = [];
  for await (const event of run.events()) {
    events.push(event);
    if (event.type === 'approval.requested') sdk.respondApproval(run.id, event.request.id, 'deny');
  }
  assert.equal((await run.result).status, 'completed');
  assert.equal(toolCalls, 1);
  assert.deepEqual(
    authorization,
    requests.map(() => 'Bearer ' + apiKey),
  );
  assert.equal(requests[0].messages[0].content, 'EXACT HOST PROMPT');
  assert.equal(requests[0].tools.length, 5);
  assert.ok(requests[1].messages.some((m) => m.role === 'tool' && m.content.includes('from-host')));
  assert.ok(
    events.some((e) => e.type === 'approval.requested' && e.request.kind === 'file-change'),
  );
  assert.deepEqual(events.find((e) => e.type === 'approval.requested').request.details, {
    cwd,
    changes: ['denied.txt'],
  });
  assert.equal(events.filter((e) => e.type === 'tool.started' && e.name === 'probe').length, 1);
  assert.ok(events.some((e) => e.type === 'text.delta'));
  assert.equal(events.findLast((e) => e.type === 'usage.updated').usage.totalTokens, 45);
  await assert.rejects(readFile(join(cwd, 'denied.txt')), { code: 'ENOENT' });
  await sdk.setSessionSystemPrompt(session.id, 'NEXT TURN');
  assert.equal((await sdk.run(session.id, 'Continue.')).status, 'completed');
  assert.equal(requests[3].messages[0].content, 'EXACT HOST PROMPT\n\nNEXT TURN');
  await sdk.closeSession(session.id);
});

test('Pi preserves run identities across resume, native fork and restart', async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), 'hh-pi-history-'));
  const sessionDir = join(cwd, 'sessions');
  const requests = [];
  const server = createServer(async (req, res) => {
    let text = '';
    for await (const chunk of req) text += chunk;
    const body = JSON.parse(text);
    requests.push(body);
    const chunk = {
      id: 'reply-' + requests.length,
      object: 'chat.completion.chunk',
      created: 1,
      model: 'history-model',
      choices: [
        {
          index: 0,
          delta: { role: 'assistant', content: 'Recorded release 42.' },
          finish_reason: null,
        },
      ],
    };
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('data: ' + JSON.stringify(chunk) + '\n\n');
    res.write(
      'data: ' +
        JSON.stringify({
          ...chunk,
          choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
        }) +
        '\n\n',
    );
    res.end('data: [DONE]\n\n');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const model = {
    id: 'history-model',
    provider: 'hh-history',
    protocol: 'chat-completions',
    baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
  };
  let driver = new PiDriver({ ...cli, cwd, sessionDir, customModels: [model] });
  let sdk = new Harness(driver);
  t.after(async () => {
    await sdk.dispose();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await rm(cwd, { recursive: true, force: true });
  });
  const selection = { id: model.id, provider: model.provider };
  const session = await sdk.createConversation({ model: selection, purpose: 'sidechat' });
  assert.equal((await sdk.describe()).capabilities.resume, true);
  assert.deepEqual((await sdk.searchHistory()).items, [], 'an empty session is not native history');
  const first = await sdk.run(session.id, 'Remember release 42.');
  assert.equal(first.status, 'completed');
  assert.equal(driver.sessionVersion(session.nativeId), session.nativeId);
  const page = await sdk.readConversation(session.nativeId);
  assert.deepEqual(
    page.messages.map((message) => [message.role, message.nativeRunId]),
    [
      ['user', first.nativeId],
      ['assistant', first.nativeId],
    ],
  );
  assert.equal(requests.length, 1, 'search and read never start another Pi run');
  const actions = await sdk.describeActions({ nativeSessionId: session.nativeId });
  assert.equal(actions.actions.forkConversation.available, true);
  const entryIds = page.messages.map((message) => message.id);
  await sdk.dispose();

  driver = new PiDriver({ ...cli, cwd, sessionDir, customModels: [model] });
  sdk = new Harness(driver);
  const history = await sdk.searchHistory();
  assert.equal(history.items.length, 1);
  assert.equal(history.items[0].nativeSessionId, session.nativeId);
  assert.equal(history.items[0].title, 'Remember release 42.');
  assert.deepEqual((await sdk.readConversation(session.nativeId)).model, selection);
  driver.expectSessionVersion(session.nativeId, history.items[0].nativeSessionVersion);
  assert.throws(
    () => driver.expectSessionVersion(session.nativeId, 'different'),
    /identity changed/,
  );
  let beforeRun;
  sdk.mount({ id: 'race', version: '1', hooks: { 'run.before': async () => beforeRun?.() } });
  const resumed = await sdk.continueConversation(session.nativeId, {
    model: selection,
    purpose: 'sidechat',
  });
  assert.equal(resumed.nativeId, session.nativeId);
  assert.equal(requests.length, 1, 'continue prepares the same native context without a run');
  const next = await sdk.run(resumed.id, 'Which release are we discussing?');
  assert.equal(next.status, 'completed');
  assert.equal(
    requests[1].messages.filter((message) =>
      JSON.stringify(message.content).includes('Remember release 42.'),
    ).length,
    1,
    'the SDK restores the first input without the host replaying it',
  );
  assert.ok(
    requests[1].messages.some((message) =>
      JSON.stringify(message.content).includes('Recorded release 42.'),
    ),
  );
  const continued = await sdk.readConversation(session.nativeId);
  assert.deepEqual(
    continued.messages.slice(0, 2).map((message) => message.id),
    entryIds,
  );
  assert.deepEqual(
    continued.messages.slice(2).map((message) => message.nativeRunId),
    [next.nativeId, next.nativeId],
  );
  assert.equal(continued.session.nativeSessionVersion, session.nativeId);
  await assert.rejects(
    sdk.continueConversation('missing-session', { model: selection }),
    /not found/,
  );
  const files = async () => (await readdir(sessionDir)).filter((file) => file.endsWith('.jsonl'));
  const [sourceFile] = await files();
  const original = await readFile(join(sessionDir, sourceFile));
  const options = {
    model: selection,
    purpose: 'sidechat',
    expectedNativeSessionVersion: session.nativeId,
  };
  await assert.rejects(
    sdk.forkConversation(session.nativeId, { ...options, expectedNativeSessionVersion: 'stale' }),
    /identity changed/,
  );
  await assert.rejects(
    sdk.forkConversation(session.nativeId, { ...options, cwd: sessionDir }),
    /working directory changed/,
  );
  await assert.rejects(sdk.forkConversation('missing-session', { model: selection }), /not found/);
  assert.deepEqual(await files(), [sourceFile]);

  // Hold a real fork at the history RPC and interleave both sides of the capability check.
  const checked = Promise.withResolvers();
  const opening = Promise.withResolvers();
  const release = Promise.withResolvers();
  const start = PiRpc.start.bind(PiRpc);
  const gate = t.mock.method(
    PiRpc,
    'start',
    async (...args) => {
      opening.resolve();
      await release.promise;
      return start(...args);
    },
    { times: 1 },
  );
  beforeRun = async () => {
    checked.resolve();
    await opening.promise;
  };
  const racing = sdk.run(resumed.id, 'Passed the capability check before fork');
  await checked.promise;
  beforeRun = undefined;
  const pendingBranch = sdk.forkConversation(session.nativeId, {
    ...options,
    systemPrompt: 'Fork only',
  });
  let branch;
  try {
    const rejected = await racing;
    assert.equal(rejected.status, 'failed');
    assert.equal(rejected.failureReason, 'runtime_rejected');
    assert.equal(sdk.getSession(resumed.id).outcomeUnknown, false);
    await assert.rejects(sdk.run(resumed.id, 'Started during fork'), {
      name: 'ActionUnavailableError',
    });
    assert.equal(sdk.getSession(resumed.id).outcomeUnknown, false);
  } finally {
    release.resolve();
    gate.mock.restore();
    branch = await pendingBranch;
  }
  assert.notEqual(branch.nativeId, session.nativeId);
  assert.equal(requests.length, 2, 'fork must not call the provider');
  assert.deepEqual((await sdk.readConversation(branch.nativeId)).messages, continued.messages);
  assert.equal((await sdk.run(branch.id, 'Explore release 43.')).status, 'completed');
  assert.equal(requests[2].messages[0].content, 'Fork only');
  assert.equal(
    requests[2].messages.filter((m) => JSON.stringify(m.content).includes('Remember release 42.'))
      .length,
    1,
  );
  assert.deepEqual(await readFile(join(sessionDir, sourceFile)), original);
  assert.equal((await sdk.run(resumed.id, 'Stay on release 42.')).status, 'completed');
  assert.doesNotMatch(JSON.stringify(requests[3].messages), /Explore release 43|Fork only/);
  await sdk.dispose();
  sdk = new Harness(new PiDriver({ ...cli, cwd, sessionDir, customModels: [model] }));
  assert.equal((await sdk.searchHistory()).items.length, 2);
  assert.equal(
    (await sdk.readConversation(session.nativeId)).messages.at(-2).text,
    'Stay on release 42.',
  );
  const reopened = await sdk.continueConversation(branch.nativeId, {
    model: selection,
    purpose: 'sidechat',
  });
  assert.equal((await sdk.run(reopened.id, 'Continue the branch.')).status, 'completed');
  assert.equal(requests.length, 5);
  assert.match(JSON.stringify(requests[4].messages), /Explore release 43/);
  assert.doesNotMatch(JSON.stringify(requests[4].messages), /Stay on release 42/);
});

test('Pi continues a session written by the former embedded SDK', async (t) => {
  const { SessionManager } = await import('@earendil-works/pi-coding-agent');
  const cwd = await mkdtemp(join(tmpdir(), 'hh-pi-upgrade-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const sessionDir = join(cwd, 'history');
  const model = {
    id: 'old-model',
    provider: 'hh-legacy',
    protocol: 'chat-completions',
    baseUrl: 'http://localhost:1/v1',
  };
  const old = SessionManager.create(cwd, sessionDir);
  old.appendModelChange(model.provider, model.id);
  old.appendCustomEntry('harness-run', 'old-run');
  const first = old.appendMessage({ role: 'user', content: 'Old input', timestamp: 1 });
  const second = old.appendMessage({
    role: 'assistant',
    model: model.id,
    provider: model.provider,
    api: 'openai-completions',
    content: [{ type: 'text', text: 'Old answer' }],
    timestamp: 2,
    stopReason: 'stop',
    usage: {
      input: 1,
      cacheRead: 0,
      cacheWrite: 0,
      output: 1,
      totalTokens: 2,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
  });
  old.appendMessage({ role: 'user', content: 'Abandoned path', timestamp: 3 });
  old.branch(second);
  old.appendCustomEntry('branch-marker', 'active');
  const id = old.getSessionId();
  const driver = new PiDriver({ ...cli, cwd, sessionDir, customModels: [model] });
  t.after(() => driver.dispose());
  const listed = await driver.listHistorySessions({ query: 'Old input' });
  assert.equal(listed.items[0].nativeSessionId, id);
  const page = await driver.readHistorySession(id);
  assert.equal(page.session.cwd, cwd);
  assert.deepEqual(
    page.messages.map((m) => [m.id, m.nativeRunId, m.text]),
    [
      [first, 'old-run', 'Old input'],
      [second, 'old-run', 'Old answer'],
    ],
  );
  await driver.resume(id, { model, tools: [], fingerprint: 'upgrade', systemPrompt: 'Continue' });
  assert.equal(driver.sessionVersion(id), id);
  const branch = await driver.fork(id, {
    model,
    tools: [],
    fingerprint: 'branch',
    systemPrompt: 'Continue',
  });
  const file = SessionManager.findById(cwd, branch, sessionDir);
  const manager = SessionManager.open(file, sessionDir);
  assert.equal(manager.getHeader().parentSession, old.getSessionFile());
  assert.equal(
    manager
      .getEntries()
      .some((entry) => entry.type === 'message' && entry.message.content === 'Abandoned path'),
    false,
  );
  assert.deepEqual((await driver.readHistorySession(branch)).messages, page.messages);
  assert.equal((await readdir(sessionDir)).filter((name) => name.endsWith('.jsonl')).length, 2);
});

test('Pi sends one provider request when the model service returns 429', async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), 'hh-pi-rate-limit-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  let requests = 0;
  const server = createServer((req, res) => {
    requests++;
    req.resume();
    res.writeHead(429, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'Rate limit exceeded' } }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const model = {
    id: 'limited',
    provider: 'hh-limited',
    protocol: 'chat-completions',
    baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
  };
  const driver = new PiDriver({ ...cli, cwd, customModels: [model] });
  t.after(() => driver.dispose());
  const id = await driver.create({ systemPrompt: 'test', fingerprint: 'test', tools: [], model });
  const result = await driver.run(id, 'once', async () => {});
  assert.equal(result.status, 'failed');
  assert.equal(result.failureReason, 'model_rate_limited');
  assert.equal(requests, 1);
});

test('Pi advertises imageInput and forwards image and resource_link prompt blocks over chat-completions and responses', async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), 'hh-pi-image-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const pngBase64 =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=';
  const requests = [];
  const server = createServer(async (req, res) => {
    let text = '';
    for await (const chunk of req) text += chunk;
    const body = JSON.parse(text);
    requests.push({ url: req.url, body });
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    if (req.url?.includes('/responses')) {
      const item = {
        type: 'message',
        id: 'msg-' + requests.length,
        role: 'assistant',
        status: 'completed',
        content: [{ type: 'output_text', text: 'saw responses image' }],
      };
      const response = {
        id: 'resp-' + requests.length,
        object: 'response',
        status: 'completed',
        output: [item],
        usage: { input_tokens: 10, output_tokens: 4, total_tokens: 14 },
      };
      res.write(
        'event: response.output_item.added\ndata: ' +
          JSON.stringify({
            type: 'response.output_item.added',
            output_index: 0,
            item: { ...item, status: 'in_progress', content: [] },
          }) +
          '\n\n',
      );
      res.write(
        'event: response.output_text.delta\ndata: ' +
          JSON.stringify({
            type: 'response.output_text.delta',
            item_id: item.id,
            output_index: 0,
            content_index: 0,
            delta: 'saw responses image',
          }) +
          '\n\n',
      );
      res.write(
        'event: response.output_item.done\ndata: ' +
          JSON.stringify({ type: 'response.output_item.done', output_index: 0, item }) +
          '\n\n',
      );
      res.write(
        'event: response.completed\ndata: ' +
          JSON.stringify({ type: 'response.completed', response }) +
          '\n\n',
      );
      res.end();
      return;
    }
    const chunk = {
      id: 'chat-' + requests.length,
      object: 'chat.completion.chunk',
      created: 1,
      model: 'vision-chat',
      choices: [
        { index: 0, delta: { role: 'assistant', content: 'saw chat image' }, finish_reason: null },
      ],
    };
    res.write('data: ' + JSON.stringify(chunk) + '\n\n');
    res.write(
      'data: ' +
        JSON.stringify({
          ...chunk,
          choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
          usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 },
        }) +
        '\n\n',
    );
    res.end('data: [DONE]\n\n');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const baseUrl = `http://127.0.0.1:${server.address().port}/v1`;
  const chatModel = {
    id: 'vision-chat',
    provider: 'hh-vision-chat',
    protocol: 'chat-completions',
    baseUrl,
  };
  const responsesModel = {
    id: 'vision-responses',
    provider: 'hh-vision-responses',
    protocol: 'responses',
    baseUrl,
  };
  const sdk = new Harness(new PiDriver({ ...cli, cwd, customModels: [chatModel, responsesModel] }));
  t.after(() => sdk.dispose());

  const info = await sdk.describe();
  assert.equal(info.capabilities.imageInput, true);

  // 1. Chat Completions: text + image + resource_link blocks
  const chatSession = await sdk.createConversation({
    model: { id: chatModel.id, provider: chatModel.provider },
  });
  const chatResult = await sdk.run(chatSession.id, 'fallback text', {
    inputBlocks: [
      { type: 'text', text: 'Describe this screenshot.' },
      { type: 'image', data: pngBase64, mimeType: 'image/png' },
      {
        type: 'resource_link',
        uri: 'file:///tmp/spec.md',
        name: 'spec.md',
        title: 'Spec Document',
      },
    ],
  });
  assert.equal(chatResult.status, 'completed');
  assert.equal(chatResult.text, 'saw chat image');
  const chatUserMsg = requests[0].body.messages.find((m) => m.role === 'user');
  assert.ok(Array.isArray(chatUserMsg.content), 'chat user message should be multimodal array');
  assert.ok(
    chatUserMsg.content.some(
      (part) =>
        part.type === 'text' &&
        part.text.includes('Describe this screenshot.') &&
        part.text.includes('Spec Document (file:///tmp/spec.md)'),
    ),
  );
  assert.ok(
    chatUserMsg.content.some(
      (part) =>
        part.type === 'image_url' && part.image_url?.url === `data:image/png;base64,${pngBase64}`,
    ),
    `unexpected chatUserMsg.content: ${JSON.stringify(chatUserMsg.content)}`,
  );

  // 2. Responses API: image-only prompt (no text block, must not leak fallback markdown input)
  const responsesSession = await sdk.createConversation({
    model: { id: responsesModel.id, provider: responsesModel.provider },
  });
  const responsesResult = await sdk.run(responsesSession.id, '![shot](file:///tmp/shot.png)', {
    inputBlocks: [{ type: 'image', data: pngBase64, mimeType: 'image/png' }],
  });
  assert.equal(responsesResult.status, 'completed');
  assert.equal(responsesResult.text, 'saw responses image');
  const responsesUserMsg = requests[1].body.input.find((m) => m.role === 'user');
  assert.ok(Array.isArray(responsesUserMsg.content), 'responses user message should be array');
  assert.ok(
    !responsesUserMsg.content.some(
      (part) => typeof part.text === 'string' && part.text.includes('![shot]'),
    ),
    'image-only prompt must not leak fallback markdown input',
  );
  assert.ok(
    responsesUserMsg.content.some(
      (part) =>
        part.type === 'input_image' && part.image_url === `data:image/png;base64,${pngBase64}`,
    ),
  );

  // 3. Combined encoded-size budget: multi-image payload exceeding 60 MiB is rejected before dispatch without disconnecting Pi
  const largeChunk = 'A'.repeat(21 * 1024 * 1024);
  const oversized = await sdk.run(chatSession.id, 'Too many large images', {
    inputBlocks: [
      { type: 'text', text: 'Compare these three large images.' },
      { type: 'image', data: largeChunk, mimeType: 'image/png' },
      { type: 'image', data: largeChunk, mimeType: 'image/png' },
      { type: 'image', data: largeChunk, mimeType: 'image/png' },
    ],
  });
  assert.equal(oversized.status, 'failed');
  assert.equal(oversized.failureReason, 'image_input_unsupported');
  assert.equal(requests.length, 2, 'oversized multi-image prompt must not reach the model');

  // The same Pi session remains connected and handles subsequent turns normally.
  const followup = await sdk.run(chatSession.id, 'Session still alive?');
  assert.equal(followup.status, 'completed');
  assert.equal(followup.text, 'saw chat image');
  assert.equal(requests.length, 3);
});
