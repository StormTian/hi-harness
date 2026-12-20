import assert from 'node:assert/strict';
import { cp, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { createChannelHost } from '../../packages/channel-host/dist/index.js';
import { createEventService } from '../../packages/events/dist/index.js';
import { openSqliteStorage } from '../../plugins/storage/sqlite/dist/index.js';
import { channelPlugin } from '../../plugins/channels/feishu/dist/index.js';
import { cliFixture, cliName } from '../support/cli-fixture.mjs';

async function setup(t) {
  const root = await mkdtemp(join(tmpdir(), 'hh-feishu-multi-chat-'));
  const cliPath = join(root, cliName('lark-cli'));
  const script = join(root, 'cli.mjs');
  await cp(new URL('../fixtures/feishu-cli.mjs', import.meta.url), script);
  await writeFile(
    cliPath,
    await cliFixture(`import(${JSON.stringify(pathToFileURL(script).href)})`),
    { mode: 0o700 },
  );
  const scenario = async (state) => {
    await writeFile(join(root, 'next.json'), JSON.stringify({ record: true, ...state }));
    await rename(join(root, 'next.json'), join(root, 'scenario.json'));
  };
  const commands = async (action) =>
    (await readFile(join(root, 'commands.jsonl'), 'utf8'))
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line))
      .filter((args) => args[1] === action);
  const historyParams = async () =>
    (await commands('GET'))
      .filter((args) => args[2] === '/open-apis/im/v1/messages')
      .map((args) => JSON.parse(args[args.indexOf('--params') + 1]));
  const rootPageReads = (params) =>
    params.filter(
      (item) =>
        item.container_id_type === 'chat' && item.container_id === 'oc_group' && !item.start_time,
    );
  const storage = await openSqliteStorage({ dataRoot: root });
  const events = createEventService({ storage });
  const owner = {
    principalId: 'product',
    scope: { tenantId: 'team', accountId: 'product', agentId: 'pa' },
    requestId: 'im',
    traceId: 'im',
  };
  let runtime;
  async function boot() {
    const deployment = await channelPlugin.configure({ cliPath }, { baseDirectory: root });
    const host = createChannelHost({
      storage,
      channels: [deployment.registration],
      ingest: events.ingest,
      ingestBatch: events.ingestBatch,
      searchEvents: events.search,
    });
    runtime = { deployment, host };
  }
  await boot();
  t.after(async () => {
    await runtime.host.close();
    await runtime.deployment.close();
    await storage.close();
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  });
  async function until(read, done) {
    const end = Date.now() + 15000;
    while (Date.now() < end) {
      const result = await read();
      if (done(result)) return result;
      await delay(50);
    }
    assert.fail('Feishu authorization timed out');
  }
  async function connect() {
    for (const expected of ['continue', 'ready']) {
      const { flow } = await runtime.host.beginConnection(owner, 'feishu');
      assert.equal(
        await until(
          () => runtime.host.authorizationStatus(owner, flow.flowId),
          (status) => status !== 'pending',
        ),
        expected,
      );
    }
  }
  async function restart() {
    await runtime.host.close();
    await runtime.deployment.close();
    await boot();
    await runtime.host.connect(owner, 'feishu');
  }
  const sync = () => runtime.host.sync(owner, 'feishu', 'im');
  const records = async () =>
    (await events.list(owner, { limit: 100 })).items.map((item) => item.received.event);
  const count = (list, text) => list.filter((event) => String(event.body).includes(text)).length;
  const resetCommands = () => writeFile(join(root, 'commands.jsonl'), '');
  await scenario({});
  await connect();
  await sync();
  await resetCommands();
  return {
    scenario,
    historyParams,
    rootPageReads,
    restart,
    sync,
    records,
    count,
    resetCommands,
  };
}

test('large Feishu group first does not block a small chat on the first poll', async (t) => {
  const h = await setup(t);
  const at = Date.now();
  await h.scenario({ rootPages: 25, at, smallChat: true });
  await delay(1100);
  await h.sync();
  const events = await h.records();
  assert.equal(h.count(events, '小群新消息'), 1);
  const roots = h.rootPageReads(await h.historyParams());
  assert.ok(roots.length > 0);
  assert.ok(roots.length < 25);
});

test('a pre-connection root reply is delivered once after restart and discovery catch-up', async (t) => {
  const h = await setup(t);
  const at = Date.now();
  await h.scenario({ rootPages: 25, at });
  await delay(1100);
  await h.sync();
  assert.equal(h.count(await h.records(), '改到周五'), 0);
  const firstRoots = h.rootPageReads(await h.historyParams());
  assert.ok(firstRoots.length > 0);
  await h.resetCommands();
  await h.restart();
  await h.sync();
  const secondRoots = h.rootPageReads(await h.historyParams());
  assert.equal(secondRoots[0].page_token, 'root-page-' + (firstRoots.length + 1));
  assert.equal(h.count(await h.records(), '改到周五'), 1);
  await h.sync();
  assert.equal(h.count(await h.records(), '改到周五'), 1);
});
