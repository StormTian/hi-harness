import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createHarness } from '@hi-harness/harness-adapter';

test(
  'Claude Code CLI executes mounted SDK tools, native approvals, AskUserQuestion, resume, and fork against a synthetic endpoint',
  { skip: process.env.HH_NATIVE_CLAUDE_CODE !== '1', timeout: 120_000 },
  async (t) => {
    const cwd = await mkdtemp(join(tmpdir(), 'hh-claude-code-native-'));
    const targetFile = join(cwd, 'note.txt');
    const requests = [];
    const toolEdits = [];
    let reqCount = 0;

    const server = createServer(async (req, res) => {
      let body = '';
      for await (const chunk of req) body += chunk;
      if (!req.url?.includes('/v1/messages')) {
        res.writeHead(200, { 'content-type': 'application/json' }).end('{}');
        return;
      }
      const parsed = JSON.parse(body);
      reqCount++;
      requests.push(parsed);
      res.writeHead(200, { 'content-type': 'text/event-stream' });

      const events = [
        {
          type: 'message_start',
          message: {
            id: `msg_${reqCount}`,
            type: 'message',
            role: 'assistant',
            content: [],
            model: parsed.model,
            stop_reason: null,
            stop_sequence: null,
            usage: { input_tokens: 15, cache_read_input_tokens: 2, output_tokens: 1 },
          },
        },
      ];

      if (reqCount === 1) {
        events.push(
          {
            type: 'content_block_start',
            index: 0,
            content_block: {
              type: 'tool_use',
              id: 'toolu_mcp_1',
              name: 'mcp__hh__goals_edit',
              input: {},
            },
          },
          {
            type: 'content_block_delta',
            index: 0,
            delta: {
              type: 'input_json_delta',
              partial_json: JSON.stringify({ title: 'revision-1' }),
            },
          },
          { type: 'content_block_stop', index: 0 },
          {
            type: 'message_delta',
            delta: { stop_reason: 'tool_use', stop_sequence: null },
            usage: { output_tokens: 10 },
          },
          { type: 'message_stop' },
        );
      } else if (reqCount === 2) {
        events.push(
          {
            type: 'content_block_start',
            index: 0,
            content_block: {
              type: 'tool_use',
              id: 'toolu_write_1',
              name: 'Write',
              input: {},
            },
          },
          {
            type: 'content_block_delta',
            index: 0,
            delta: {
              type: 'input_json_delta',
              partial_json: JSON.stringify({ file_path: targetFile, content: 'claude-code-ok' }),
            },
          },
          { type: 'content_block_stop', index: 0 },
          {
            type: 'message_delta',
            delta: { stop_reason: 'tool_use', stop_sequence: null },
            usage: { output_tokens: 12 },
          },
          { type: 'message_stop' },
        );
      } else if (reqCount === 3) {
        events.push(
          {
            type: 'content_block_start',
            index: 0,
            content_block: {
              type: 'tool_use',
              id: 'toolu_ask_1',
              name: 'AskUserQuestion',
              input: {},
            },
          },
          {
            type: 'content_block_delta',
            index: 0,
            delta: {
              type: 'input_json_delta',
              partial_json: JSON.stringify({
                questions: [
                  {
                    question: 'Which option?',
                    header: 'Choice',
                    options: [
                      { label: 'Alpha', description: 'First' },
                      { label: 'Beta', description: 'Second' },
                    ],
                    multiSelect: false,
                  },
                ],
              }),
            },
          },
          { type: 'content_block_stop', index: 0 },
          {
            type: 'message_delta',
            delta: { stop_reason: 'tool_use', stop_sequence: null },
            usage: { output_tokens: 12 },
          },
          { type: 'message_stop' },
        );
      } else {
        const answer = `response-${reqCount}`;
        events.push(
          { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
          { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: answer } },
          { type: 'content_block_stop', index: 0 },
          {
            type: 'message_delta',
            delta: { stop_reason: 'end_turn', stop_sequence: null },
            usage: { output_tokens: 6 },
          },
          { type: 'message_stop' },
        );
      }

      for (const ev of events) {
        res.write(`event: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`);
      }
      res.end();
    });

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const options = {
      cwd,
      command: process.env.HH_CLAUDE_CODE_COMMAND ?? 'claude',
      env: {
        PATH: process.env.PATH,
        HOME: cwd,
        USERPROFILE: cwd,
        CLAUDE_CONFIG_DIR: join(cwd, '.claude'),
        ANTHROPIC_API_KEY: 'sk-ant-synthetic-test',
        ANTHROPIC_BASE_URL: `http://127.0.0.1:${server.address().port}`,
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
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
            toolEdits.push(title);
            return { saved: title };
          },
        },
      ],
    };

    let sdk = createHarness('claude-code', options);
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
    assert.ok(info.version);

    const sessionOptions = {
      systemPrompt: 'Use the Claude Code fixture workspace.',
      permission: 'ask',
    };
    const session = await sdk.createConversation(sessionOptions);
    const run = sdk.startRun(session.id, 'Run tools and ask a question.');
    const approvals = [];
    const asked = [];
    const chunks = [];
    for await (const event of run.events()) {
      if (event.type === 'approval.requested') {
        approvals.push(event.request.kind);
        await sdk.respondApproval(run.id, event.request.id, 'allow');
      }
      if (event.type === 'user-input.requested') {
        asked.push(event.request.questions[0]?.question);
        await sdk.respondUserInput(run.id, event.request.id, {
          [event.request.questions[0].id]: { answers: ['Alpha'] },
        });
      }
      if (event.type === 'text.delta' || event.type === 'text.replace') {
        chunks.push(event.text);
      }
    }
    const result = await run.result;
    assert.equal(result.status, 'completed', result.failureDetails);
    assert.equal(result.text, 'response-4');
    assert.equal(chunks.join(''), 'response-4');
    assert.deepEqual(toolEdits, ['revision-1']);
    assert.deepEqual(approvals, ['file-change']);
    assert.deepEqual(asked, ['Which option?']);
    assert.equal(await readFile(targetFile, 'utf8'), 'claude-code-ok');
    assert.match(JSON.stringify(requests[0]), /Use the Claude Code fixture workspace\./);
    assert.match(JSON.stringify(requests[3]), /Alpha/);

    await sdk.closeSession(session.id);
    await sdk.dispose();

    // Cross-process resume
    sdk = createHarness('claude-code', options);
    sdk.mount(extension);
    const resumed = await sdk.continueConversation(session.nativeId, sessionOptions);
    const followup = await sdk.run(resumed.id, 'Continue after restart.');
    assert.equal(followup.status, 'completed', followup.failureDetails);
    assert.equal(followup.text, 'response-5');
    assert.match(JSON.stringify(requests[4].messages), /response-4/);

    // Native fork
    const forked = await sdk.forkConversation(session.nativeId, sessionOptions);
    assert.notEqual(forked.nativeId, session.nativeId);
    const forkResult = await sdk.run(forked.id, 'Forked branch turn.');
    assert.equal(forkResult.status, 'completed', forkResult.failureDetails);
    assert.equal(forkResult.text, 'response-6');
    assert.match(JSON.stringify(requests[5].messages), /response-4/);

    await sdk.closeSession(resumed.id);
    await sdk.closeSession(forked.id);
  },
);
