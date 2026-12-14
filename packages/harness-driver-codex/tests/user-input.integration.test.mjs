import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { Harness } from '@hi-harness/harness-adapter';
import { CodexDriver } from '@hi-harness/harness-driver-codex';

for (const mode of ['answer', 'wrong-turn'])
  test(`Codex user input RPC ${mode}`, async () => {
    const dir = await mkdtemp(tmpdir() + '/hh-codex-input-');
    const script = dir + '/native.mjs';
    await writeFile(
      script,
      `
import { createInterface } from 'node:readline';
const send = o => process.stdout.write(JSON.stringify(o)+'\\n');
const finish = text => { send({ method:'item/completed',params:{threadId:'thread',turnId:'turn',item:{id:'final',type:'agentMessage',text}} }); send({method:'turn/completed',params:{threadId:'thread',turn:{id:'turn',status:'completed'}}}); };
createInterface({input:process.stdin}).on('line',line=>{
 const m = JSON.parse(line); const reply = result => send({id:m.id,result});
 if(m.method==='initialize')reply({userAgent:'codex/0.166.0'});
 else if(m.method==='thread/start')reply({thread:{id:'thread'}});
 else if(m.method==='thread/unsubscribe')reply({});
 else if(m.method==='turn/start'){
   reply({turn:{id:'turn'}}); send({method:'turn/started',params:{threadId:'thread',turn:{id:'turn'}}});
   send({id:42,method:'item/tool/requestUserInput',params:{threadId:'thread',turnId:${JSON.stringify(mode === 'wrong-turn' ? 'other' : 'turn')},itemId:'call',isBlocking:true,questions:[{id:'q',header:'test',question:'choose',isSecret:false,options:[{label:'A',description:'one'}]}]}});
 } else if(m.id===42) finish(JSON.stringify(m.result ?? m.error));
});`,
    );
    const h = new Harness(
      new CodexDriver({ cwd: dir, command: process.execPath, commandArgs: [script] }),
    );
    try {
      const session = await h.createConversation();
      const run = h.startRun(session.id, 'ask');
      const events = [];
      for await (const e of run.events()) {
        events.push(e);
        if (e.type === 'user-input.requested' && mode === 'answer') {
          assert.throws(() => h.respondUserInput(run.id, e.request.id, {}), /Invalid/);
          h.respondUserInput(run.id, e.request.id, { q: { answers: ['custom 123'] } });
          assert.throws(
            () => h.respondUserInput(run.id, e.request.id, { q: { answers: ['again'] } }),
            /already answered/,
          );
        }
      }
      const result = await run.result;
      if (mode === 'answer')
        assert.deepEqual(JSON.parse(result.text), { answers: { q: { answers: ['custom 123'] } } });
      else {
        assert.equal(events.filter((e) => e.type === 'user-input.requested').length, 0);
        assert.equal(JSON.parse(result.text).code, -32601);
      }
    } finally {
      await h.dispose();
      await rm(dir, { recursive: true, force: true });
    }
  });
