import assert from 'node:assert/strict';
import { channel } from 'node:diagnostics_channel';
import { test } from 'node:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { Harness } from '@hi-harness/harness-adapter';
import { CodexDriver } from '@hi-harness/harness-driver-codex';

const usage = (n) => ({
  inputTokens: n * 100,
  cachedInputTokens: n * 20,
  outputTokens: n * 10,
  reasoningOutputTokens: n * 5,
  totalTokens: n * 110,
});

async function fixture(t, turns) {
  const root = await mkdtemp(tmpdir() + '/hh-token-usage-');
  const command = root + '/fixture.mjs';
  await writeFile(
    command,
    `import { createInterface } from 'node:readline';
const turns = ${JSON.stringify(turns)};
let n = 0;
const send = value => process.stdout.write(JSON.stringify(value) + '\\n');
createInterface({ input: process.stdin }).on('line', line => {
  const m = JSON.parse(line);
  const reply = result => send({ id: m.id, result });
  if (m.method === 'initialize') reply({ userAgent: 'codex_cli_rs/0.166.0' });
  else if (m.method === 'thread/start') reply({ thread: { id: 'thread' } });
  else if (m.method === 'thread/unsubscribe') reply({});
  else if (m.method === 'turn/start') {
    const id = 'turn-' + n;
    const turn = turns[n++];
    reply({ turn: { id } });
    send({ method: 'turn/started', params: { threadId: 'thread', turn: { id } } });
    for (const record of turn.records) send({ method: 'thread/tokenUsage/updated', params: {
      threadId: 'thread', turnId: id, ...record,
    } });
    send({ method: 'turn/completed', params: { threadId: 'thread', turn: {
      id, status: turn.status ?? 'completed',
    } } });
  }
});`,
  );
  const h = new Harness(
    new CodexDriver({ command: process.execPath, commandArgs: [command], cwd: root }),
  );
  t.after(async () => {
    await h.dispose();
    await rm(root, { recursive: true, force: true });
  });
  const session = await h.createConversation();
  return async (options) => {
    const handle = h.startRun(session.id, 'Synthetic usage probe', options);
    const events = [];
    for await (const event of handle.events()) events.push(event);
    return {
      result: await handle.result,
      samples: events.filter((e) => e.type === 'usage.updated').map((e) => e.usage),
    };
  };
}

const sample = (total, last = usage(1)) => ({ tokenUsage: { total, last } });

test('Codex usage excludes thread history, accumulates model calls, and deduplicates snapshots per Run', async (t) => {
  const run = await fixture(t, [
    {
      records: [
        sample(usage(11)),
        sample(usage(11)),
        sample(usage(13), usage(2)),
        sample(usage(12)), // stale counter must not move the baseline backwards
        sample(usage(13), usage(2)),
        { ...sample(usage(99)), turnId: 'foreign-turn' },
        { ...sample(usage(99)), threadId: 'foreign-thread' },
      ],
    },
    { records: [sample(usage(14))] },
  ]);
  assert.deepEqual((await run()).samples, [usage(1), usage(3)]);
  assert.deepEqual((await run()).samples, [usage(1)]);
});

test('Local run diagnostics identify the active Codex process and clear attribution when it finishes', async (t) => {
  const run = await fixture(t, [{ records: [sample(usage(1))] }]);
  const conversation = {
    scope: 'fixture-scope',
    id: 'fixture-conversation',
    title: 'Fixture chat',
    goalId: 'fixture-goal',
  };
  const processChannel = channel('hh.codex.processes');
  const activityChannel = channel('hh.codex.activity');
  const snapshots = [];
  const collect = () => {
    const processes = [];
    processChannel.publish(processes);
    snapshots.push(processes);
  };
  activityChannel.subscribe(collect);
  try {
    assert.deepEqual(
      (
        await run({
          diagnosticActivity: 'goal',
          diagnosticConversation: conversation,
        })
      ).samples,
      [usage(1)],
    );
  } finally {
    activityChannel.unsubscribe(collect);
  }
  const [[started], [ended]] = snapshots;
  assert.ok(started.pid > 0);
  assert.equal(started.active, true);
  assert.equal(started.activity, 'goal');
  assert.deepEqual(started.conversation, conversation);
  assert.equal(ended.pid, started.pid);
  assert.equal(ended.revision, started.revision + 1);
  assert.equal(ended.active, false);
  assert.equal(ended.conversation, undefined);
});
