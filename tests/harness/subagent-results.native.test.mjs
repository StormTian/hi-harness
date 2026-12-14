import { createHarnessRuntime, runHarnessInference } from '@hi-harness/execution';
import { readFile, writeFile, mkdir, unlink, mkdtemp, rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import test from 'node:test';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { createRuntimeHost } from '../../apps/runtime-service/dist/harnesses.js';
import { createRuntimeConversationService } from '../../packages/conversations/dist/index.js';
import { openSqliteStorage } from '../../plugins/storage/sqlite/dist/index.js';
import { createSubagentResults } from '../../apps/runtime-service/dist/bootstrap/conversations/subagent-results.js';
async function probe(t, active) {
  const root = await mkdtemp(join(tmpdir(), 'hh-native-child-')),
    home = join(root, 'home'),
    cwd = join(root, 'workspace');
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(home, { recursive: true });
  await mkdir(cwd, { recursive: true });
  const auth = JSON.parse(
    await readFile(
      join(process.env.HH_LIVE_CODEX_HOME ?? join(homedir(), '.codex'), 'auth.json'),
      'utf8',
    ),
  );
  if (auth.auth_mode !== 'chatgpt') throw Error('Existing ChatGPT login required for live test');
  auth.tokens.refresh_token = '';
  await writeFile(join(home, 'auth.json'), JSON.stringify(auth), { mode: 0o600 });
  await writeFile(
    join(home, 'config.toml'),
    'model="gpt-6.1-sol"\n[features]\nplugins=false\napps=false\n',
  );
  const marker = 'CHILD_RESULT_' + randomUUID();
  await writeFile(join(cwd, 'read-only-evidence.txt'), marker);
  const context = {
    scope: { tenantId: 'acceptance', accountId: 'isolated', agentId: 'probe' },
    principalId: 'owner',
    requestId: 'probe',
    traceId: 'probe',
  };
  const storage = await openSqliteStorage({ dataRoot: join(root, 'data') });
  const activities = [],
    spoken = [],
    errors = [];
  let bridge;
  const host = createRuntimeHost({
    bindRuntime: createHarnessRuntime,
    completeInference: runHarnessInference,
    profiles: [
      {
        profileId: 'codex',
        kind: 'codex',
        hostId: 'local',
        scope: context.scope,
        principalId: 'owner',
        driver: {
          kind: 'codex',
          options: {
            cwd,
            env: { ...process.env, CODEX_HOME: home },
            model: 'gpt-6.1-sol',
            approvalPolicy: 'never',
            sandbox: 'read-only',
            networkAccess: false,
            timeoutMs: 120000,
          },
        },
      },
    ],
    tools: {
      list: async () => [
        {
          name: 'speak',
          description: 'Deliver a concise result to the user. Local acceptance capture only.',
          inputSchema: {
            type: 'object',
            properties: { text: { type: 'string' } },
            required: ['text'],
            additionalProperties: false,
          },
        },
      ],
      invoke: async (_, call) => {
        spoken.push({ at: Date.now(), ...call });
        return { callId: call.callId, output: { status: 'delivered' } };
      },
    },
    systemPrompt:
      'You are running an isolated native subagent lifecycle acceptance. Follow the user task. Child agents only return their requested evidence. The parent must return promptly after spawning, and must NOT wait or poll. When the host later delivers a subagent completion receipt, read the referenced result file and call speak with the evidence marker exactly once. Never send external messages or modify other files.',
    onSubagentActivity: async (c, a) => {
      activities.push({ at: Date.now(), ...a });
      await bridge.observe(c, a);
    },
    onSubagentError: (e) => errors.push(String(e)),
  });
  const bundle = createRuntimeConversationService({
    storage,
    runtimes: host,
    runtimeProfileId: 'codex',
  });
  bridge = createSubagentResults({
    storage,
    runtimes: host,
    conversations: bundle.conversations,
    directory: join(root, 'results'),
    onError: (e) => errors.push(String(e)),
  });
  let evidence;
  try {
    const main = await bundle.conversations.main(context);
    await bundle.conversations.send(context, {
      conversationId: main.conversationId,
      clientMessageId: randomUUID(),
      text: `Spawn one native subagent named delayed_probe. Tell it to run /bin/sleep 10, then read ${join(cwd, 'read-only-evidence.txt')} and return its exact content as its final answer. Do not give it the marker yourself. You must immediately finish this turn with STARTED after spawning; do not wait or poll and do not call speak now. The host will wake you when it finishes.`,
    });
    if (active) {
      const firstDeadline = Date.now() + 60000;
      while (Date.now() < firstDeadline) {
        const s = await bundle.conversations.snapshot(context);
        if (s.turns[0]?.state === 'succeeded') break;
        await new Promise((r) => setTimeout(r, 200));
      }
      await bundle.conversations.send(context, {
        conversationId: main.conversationId,
        clientMessageId: randomUUID(),
        text: 'Run /bin/sleep 15 and then say ACK. If the host sends a child-result receipt meanwhile, read and deliver that result using speak in this same turn. Do not start another child.',
      });
    }
    const until = Date.now() + 150000;
    let snap;
    while (Date.now() < until) {
      snap = await bundle.conversations.snapshot(context);
      if (
        spoken.length &&
        snap.turns.every((t) => ['succeeded', 'failed', 'cancelled'].includes(t.state))
      )
        break;
      await new Promise((r) => setTimeout(r, 500));
    }
    snap = await bundle.conversations.snapshot(context);
    evidence = { marker, activities, spoken, errors, turns: snap.turns, messages: snap.messages };
    await writeFile(join(root, 'result.json'), JSON.stringify(evidence, null, 2));
    if (spoken.length !== 1 || !JSON.stringify(spoken[0]).includes(marker))
      throw Error('Expected exactly one delivered marker');
    if (snap.turns.length !== 2 || snap.turns.some((t) => t.state !== 'succeeded'))
      throw Error('Expected parent initial turn and automatic followup');
    if (errors.length) throw Error(errors.join('; '));
    const receipt = snap.messages.find((m) => m.origin === 'platform');
    if (active && receipt?.steering?.receipt.status !== 'accepted')
      throw Error('Expected in-flight steering');
    if (!active && receipt?.steering) throw Error('Expected idle wake, not steering');
  } finally {
    await bridge.close();
    await bundle.close();
    await host.close();
    await storage.close();
    await unlink(join(home, 'auth.json'));
  }
}
for (const active of [false, true])
  test(
    `real Codex child completion ${active ? 'steers busy parent' : 'wakes idle parent'} and delivers once`,
    { skip: process.env.HH_LIVE_SUBAGENTS !== '1', timeout: 180000 },
    async (t) => probe(t, active),
  );
