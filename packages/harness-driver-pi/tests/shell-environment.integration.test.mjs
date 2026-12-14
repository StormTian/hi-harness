import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import test from 'node:test';
import { Harness } from '@hi-harness/harness-adapter';
import { PiDriver } from '@hi-harness/harness-driver-pi';
import { piCli as cli } from '../../../tests/fixtures/pi-cli.mjs';

test('Pi prepares Bash environment after approval, for each command, and releases it once', async (t) => {
  const requests = [];
  const server = createServer(async (req, res) => {
    let data = '';
    for await (const chunk of req) data += chunk;
    const body = JSON.parse(data);
    requests.push(body);
    const calls = body.messages.filter((message) => message.role === 'tool');
    const next = calls.length < 2;
    const delta = next
      ? {
          role: 'assistant',
          tool_calls: [
            {
              index: 0,
              id: 'bash-' + calls.length,
              type: 'function',
              function: {
                name: 'bash',
                arguments: JSON.stringify({
                  command: 'printf "env=%s|session=%s" "$HH_TEST_BASH_VALUE" "$HH_SESSION_ID"',
                }),
              },
            },
          ],
        }
      : { role: 'assistant', content: 'done' };
    const frame = {
      id: 'reply',
      object: 'chat.completion.chunk',
      created: 1,
      model: 'test',
      choices: [{ index: 0, delta, finish_reason: null }],
    };
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('data: ' + JSON.stringify(frame) + '\n\n');
    res.write(
      'data: ' +
        JSON.stringify({
          ...frame,
          choices: [{ index: 0, delta: {}, finish_reason: next ? 'tool_calls' : 'stop' }],
        }) +
        '\n\n',
    );
    res.end('data: [DONE]\n\n');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  let prepared = 0,
    disposed = 0;
  const model = { id: 'test', provider: 'hh-fixture' };
  const sdk = new Harness(
    new PiDriver({
      ...cli,
      cwd: tmpdir(),
      customModels: [
        {
          ...model,
          protocol: 'chat-completions',
          baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
        },
      ],
      shellEnvironment: {
        async prepare(_signal, sessionEnv, cwd) {
          assert.equal(sessionEnv.HH_SESSION_ID, 'allowed');
          assert.equal(cwd, tmpdir());
          return {
            HH_TEST_BASH_VALUE: 'prepared-' + ++prepared,
            HH_SESSION_ID: 'stale-provider-value',
          };
        },
        async dispose() {
          disposed++;
        },
      },
    }),
  );
  t.after(() => sdk.dispose());
  const denied = await sdk.createConversation({ permission: 'ask', model });
  const deniedRun = sdk.startRun(denied.id, 'Run Bash.');
  for await (const event of deniedRun.events()) {
    if (event.type === 'approval.requested')
      sdk.respondApproval(deniedRun.id, event.request.id, 'deny');
  }
  await deniedRun.result;
  assert.equal(prepared, 0);
  const allowed = await sdk.createConversation({
    permission: 'full',
    model,
    env: { HH_SESSION_ID: 'allowed' },
  });
  const run = sdk.startRun(allowed.id, 'Run Bash twice.');
  assert.equal((await run.result).status, 'completed');
  assert.equal(prepared, 2);
  const toolOutputs = requests.at(-1).messages.filter((message) => message.role === 'tool');
  assert.match(JSON.stringify(toolOutputs[0]), /env=prepared-1\|session=allowed/);
  assert.match(JSON.stringify(toolOutputs[1]), /env=prepared-2\|session=allowed/);
  assert.equal(process.env.HH_TEST_BASH_VALUE, undefined);
  await sdk.dispose();
  await sdk.dispose();
  assert.equal(disposed, 1);
});
