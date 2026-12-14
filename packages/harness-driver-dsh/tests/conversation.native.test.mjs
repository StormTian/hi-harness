import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createHarness } from '@hi-harness/harness-adapter';

test(
  'DSH delivers conversation context, committed assistant text and a resumed native session',
  { skip: process.env.HH_NATIVE_DSH !== '1', timeout: 120_000 },
  async (t) => {
    const cwd = await mkdtemp(join(tmpdir(), 'hh-dsh-'));
    const requests = [];
    const updatesFromTools = [];
    const server = createServer(async (req, res) => {
      if (!req.url?.endsWith('/messages')) {
        res.writeHead(404).end();
        return;
      }
      let payload = '';
      for await (const chunk of req) payload += chunk;
      const { messages, tools } = JSON.parse(payload);
      requests.push(messages);
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const call = requests.length % 2 === 1;
      const mounted = tools?.find((tool) => tool.name.endsWith('goals_edit'));
      const index = Math.ceil(requests.length / 2);
      const answer = 'response-' + index;
      const block = call
        ? { type: 'tool_use', id: 'native-edit-' + index, name: mounted?.name, input: {} }
        : { type: 'text', text: '' };
      const delta = call
        ? { type: 'input_json_delta', partial_json: JSON.stringify({ title: 'revision-' + index }) }
        : { type: 'text_delta', text: answer };
      for (const event of [
        { type: 'message_start', message: { usage: { input_tokens: 12 } } },
        { type: 'content_block_start', index: 0, content_block: block },
        { type: 'content_block_delta', index: 0, delta },
        { type: 'content_block_stop', index: 0 },
        {
          type: 'message_delta',
          delta: { stop_reason: call ? 'tool_use' : 'end_turn' },
          usage: { output_tokens: 4 },
        },
        { type: 'message_stop' },
      ]) {
        res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
      }
      res.end();
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const options = {
      cwd,
      command: process.env.HH_DSH_COMMAND ?? 'dsh',
      env: {
        PATH: process.env.PATH,
        HOME: cwd,
        USERPROFILE: cwd,
        DSH_HOME: join(cwd, '.dsh'),
        DEEPSEEK_API_KEY: 'synthetic-dsh-key',
        DEEPSEEK_BASE_URL: `http://127.0.0.1:${server.address().port}/v1`,
      },
    };
    const extension = {
      id: 'hh-test',
      version: '1',
      tools: [
        {
          name: 'goals_edit',
          description: 'Edit a test title',
          inputSchema: {
            type: 'object',
            properties: { title: { type: 'string' } },
            required: ['title'],
          },
          async execute({ title }) {
            updatesFromTools.push(title);
            return { saved: title };
          },
        },
      ],
    };
    let sdk = createHarness('dsh', options);
    sdk.mount(extension);
    t.after(async () => {
      try {
        await sdk.dispose();
      } finally {
        server.closeAllConnections();
        await new Promise((resolve) => server.close(resolve));
        await rm(cwd, { recursive: true, force: true });
      }
    });
    const info = await sdk.describe();
    assert.equal(info.availability, 'ready', info.unavailableReason);
    const sessionOptions = { systemPrompt: 'Use the DSH fixture workspace.' };
    const session = await sdk.createConversation(sessionOptions);
    const run = sdk.startRun(session.id, 'Check the DSH fixture.');
    const updates = [];
    for await (const event of run.events()) {
      if (event.type === 'approval.requested')
        await sdk.respondApproval(run.id, event.request.id, 'allow');
      if (event.type === 'text.delta' || event.type === 'text.replace') updates.push(event.text);
    }
    const result = await run.result;
    assert.equal(result.status, 'completed', result.failureDetails);
    assert.equal(result.text, 'response-1');
    assert.equal(updates.join(''), 'response-1');
    assert.match(JSON.stringify(requests[0]), /Use the DSH fixture workspace\./);
    assert.match(JSON.stringify(requests[0]), /Check the DSH fixture\./);
    await sdk.closeSession(session.id);
    await sdk.dispose();

    sdk = createHarness('dsh', options);
    sdk.mount(extension);
    const resumed = await sdk.continueConversation(session.nativeId, sessionOptions);
    const next = sdk.startRun(resumed.id, 'Continue with the prior answer.');
    for await (const event of next.events())
      if (event.type === 'approval.requested')
        await sdk.respondApproval(next.id, event.request.id, 'allow');
    const followup = await next.result;
    assert.equal(followup.status, 'completed', followup.failureDetails);
    assert.equal(followup.text, 'response-2');
    assert.match(JSON.stringify(requests[2]), /response-1/);
    assert.deepEqual(updatesFromTools, ['revision-1', 'revision-2']);
    assert.match(JSON.stringify(requests[1].at(-1)), /revision-1/);
    assert.match(JSON.stringify(requests[3].at(-1)), /revision-2/);
    await sdk.closeSession(resumed.id);
    const reference = await sdk.readReference(session.nativeId);
    // DSH persists consecutive ACP text blocks as a single native user message.
    const instructions = 'Runtime instructions:\n' + sessionOptions.systemPrompt + '\n\n';
    assert.deepEqual(
      reference.messages.map(({ role, text }) => [role, text]),
      [
        ['user', instructions + 'Check the DSH fixture.'],
        ['assistant', 'response-1'],
        ['user', instructions + 'Continue with the prior answer.'],
        ['assistant', 'response-2'],
      ],
    );
  },
);
