import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { Harness } from '@hi-harness/harness-adapter';
import { CodexDriver } from '@hi-harness/harness-driver-codex';

async function fixture(t, computerUseAllowed) {
  const root = await mkdtemp(tmpdir() + '/hh-cua-approval-');
  const command = root + '/codex.mjs';
  await writeFile(
    command,
    `import {createInterface} from 'node:readline';
const send=m=>process.stdout.write(JSON.stringify(m)+'\\n');
let turn=0, call=0, answers=[];
const notify=(method,params)=>send({method,params:{threadId:'thread',turnId:'turn-'+turn,...params}});
const ask=()=>{
 const other=call===2;
 const params={threadId:'thread',turnId:'turn-'+turn,serverName:'cua_repl',mode:'form',message:'Allow Computer Use to use the synthetic app?',requestedSchema:{type:'object',properties:{}},_meta:{codex_approval_kind:'mcp_tool_call',connector_id:'computer-use',tool_params:{app:other?'test.other':'test.app'},tool_params_display:[{name:'app',value:other?'Other test app':'Synthetic app'}]}};
 send({id:'app-'+turn+'-'+call,method:'mcpServer/elicitation/request',params});
};
createInterface({input:process.stdin}).on('line',line=>{
 const m=JSON.parse(line),reply=result=>send({id:m.id,result});
 if(m.method==='initialize')reply({userAgent:'codex_cli_rs/0.166.0'});
 else if(m.method==='thread/start')reply({thread:{id:'thread'}});
 else if(m.method==='turn/start'){
  ++turn;call=0;answers=[];reply({turn:{id:'turn-'+turn}});
  notify('turn/started',{turn:{id:'turn-'+turn}});ask();
 }else if(typeof m.id==='string' && m.id.startsWith('app-')){
  if(m.error)throw Error('Elicitation was dropped');
  answers.push(m.result.action);
  if(call++<2)ask();else{
   notify('item/completed',{item:{id:'answer',type:'agentMessage',text:JSON.stringify(answers)}});
   notify('turn/completed',{turn:{id:'turn-'+turn,status:'completed'}});
  }
 }else if(m.method==='turn/interrupt'){
  reply({});notify('turn/completed',{turn:{id:'turn-'+turn,status:'interrupted'}});
 }else if(m.method==='thread/unsubscribe')reply({});
});
`,
  );
  const harness = new Harness(
    new CodexDriver({
      command: process.execPath,
      commandArgs: [command],
      cwd: root,
      timeoutMs: 2000,
      computerUseAllowed,
      approvalPolicy: 'on-request',
      sandbox: 'workspace-write',
    }),
  );
  t.after(async () => {
    await harness.dispose();
    await rm(root, { recursive: true, force: true });
  });
  return { harness, session: await harness.createConversation() };
}

test('Codex Computer Use reuses a host-owned application grant but still requests another app', async (t) => {
  const checks = [];
  const { harness, session } = await fixture(t, async (app) => {
    checks.push(app.appId);
    return app.appId === 'test.app';
  });
  const run = harness.startRun(session.id, 'Synthetic stored grant');
  const requested = [];
  for await (const event of run.events())
    if (event.type === 'approval.requested') {
      requested.push(event.request.details.appId);
      harness.respondApproval(run.id, event.request.id, 'deny');
    }
  assert.deepEqual(requested, ['test.other']);
  assert.deepEqual(checks, ['test.app', 'test.other']);
  assert.deepEqual(JSON.parse((await run.result).text), ['accept', 'accept', 'decline']);
});
