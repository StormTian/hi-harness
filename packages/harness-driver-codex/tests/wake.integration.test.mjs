import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { Harness } from '@hi-harness/harness-adapter';
import { CodexDriver } from '@hi-harness/harness-driver-codex';

for (const mode of [
  'lost-completion',
  'exit-interrupted',
  'exit-unconfirmed',
  'awake-cancel',
  'manual-stop-on-wake',
]) {
  test('Codex wake recovery: ' + mode, { timeout: 20000 }, async (t) => {
    const root = await mkdtemp(tmpdir() + '/hh-wake-test-');
    const script = root + '/native.mjs';
    await writeFile(
      script,
      `
      import { createInterface } from 'node:readline';
      const mode = ${JSON.stringify(mode)};
      const send = msg => process.stdout.write(JSON.stringify(msg) + '\\n');
      createInterface({input: process.stdin}).on('line', line => {
        const msg = JSON.parse(line);
        const reply = result => send({id: msg.id, result});
        if (msg.method === 'initialize') reply({userAgent:'codex/0.166.0'});
        if (msg.method === 'thread/start') reply({thread:{id:'thread'}});
        if (msg.method === 'thread/unsubscribe') reply({});
        if (msg.method === 'turn/start') {
          reply({turn:{id:'original'}});
          if (mode.startsWith('exit-')) setTimeout(() => process.exit(1), 150);
          if (mode === 'awake-cancel') setTimeout(() => send({method:'turn/completed',
            params:{threadId:'thread',turn:{id:'original',status:'interrupted'}}}), 150);
        }
        if (msg.method === 'turn/interrupt') {
          reply({});
          send({method:'turn/completed',params:{threadId:'thread',turn:{id:'original',status:'interrupted'}}});
        }
        if (msg.method === 'thread/read') reply({thread:{id:'thread', turns:[
          {id:'original', status: mode === 'exit-unconfirmed' ? 'inProgress' : mode === 'exit-interrupted' ? 'interrupted' : 'completed',
           items:[{type:'agentMessage',text:'recovered answer'}]},
          {id:'other',status:'completed',items:[{type:'agentMessage',text:'wrong answer'}]}
        ]}});
      });`,
    );
    const driver = new CodexDriver({
      command: process.execPath,
      commandArgs: [script],
      cwd: root,
      reconnectOnDisconnect: true,
    });
    const harness = new Harness(driver);
    t.after(async () => {
      await harness.dispose();
      await rm(root, { recursive: true, force: true });
    });
    const session = await harness.createConversation();
    const run = harness.startRun(session.id, 'original request');
    const realNow = Date.now.bind(Date);
    let offset = 0;
    t.mock.method(Date, 'now', () => realNow() + offset);
    const recoveredText = [];
    for await (const event of run.events()) {
      if (event.type === 'text.replace') recoveredText.push(event.text);
      if (event.type === 'run.started' && mode !== 'awake-cancel') {
        offset = 60_000;
        if (mode === 'manual-stop-on-wake') await harness.interrupt(run.id);
      }
    }
    const result = await run.result;
    if (mode === 'lost-completion') {
      assert.equal(result.status, 'completed');
      assert.equal(result.text, 'recovered answer');
      assert.deepEqual(recoveredText, ['recovered answer']);
    } else if (mode === 'awake-cancel' || mode === 'manual-stop-on-wake')
      assert.equal(result.status, 'cancelled');
    else assert.equal(result.failureReason, 'runtime_wake_interrupted');
  });
}
