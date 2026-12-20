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
  const root = await mkdtemp(join(tmpdir(), 'hh-feishu-recovery-'));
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
  const deployment = await channelPlugin.configure({ cliPath }, { baseDirectory: root });
  const host = createChannelHost({
    storage,
    channels: [deployment.registration],
    ingest: events.ingest,
    ingestBatch: events.ingestBatch,
    searchEvents: events.search,
  });
  t.after(async () => {
    await host.close();
    await deployment.close();
    await storage.close();
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  });
  const owner = {
    principalId: 'product',
    scope: { tenantId: 'team', accountId: 'product', agentId: 'pa' },
    requestId: 'im',
    traceId: 'im',
  };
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
      const { flow } = await host.beginConnection(owner, 'feishu');
      assert.equal(
        await until(
          () => host.authorizationStatus(owner, flow.flowId),
          (status) => status !== 'pending',
        ),
        expected,
      );
    }
  }
  const sync = () => host.sync(owner, 'feishu', 'im');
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
    sync,
    records,
    count,
    resetCommands,
  };
}

test('resets a bad discovery page token and recovers on later syncs', async (t) => {
  const h = await setup(t);
  const at = Date.now();
  await h.scenario({ rootPages: 25, at, rootRepeatAt: 2 });
  await delay(1100);
  await h.sync();
  const first = h.rootPageReads(await h.historyParams());
  assert.equal(first.length, 2);
  assert.equal(first[1].page_token, 'root-page-2');
  await h.resetCommands();
  await h.scenario({ rootPages: 25, at });
  await h.sync();
  const second = h.rootPageReads(await h.historyParams());
  assert.equal(second[0].page_token, undefined);
  assert.ok(second.length > 1);
  for (let i = 0; i < 4; i++) {
    const events = await h.records();
    if (h.count(events, '改到周五') === 1) break;
    await h.resetCommands();
    await h.sync();
  }
  const events = await h.records();
  assert.equal(h.count(events, '改到周五'), 1);
});

test('retries a temporarily inaccessible topic with its original window', async (t) => {
  const h = await setup(t);
  const at = Date.now();
  await h.scenario({ rootPages: 1, at, threadInaccessible: 'omt_topic' });
  await delay(2500);
  await h.sync();
  assert.equal(h.count(await h.records(), '改到周五'), 0);
  await h.scenario({ rootPages: 1, at });
  await h.sync();
  let events = await h.records();
  assert.equal(h.count(events, '改到周五'), 1);
  assert.match(
    String(events.find((event) => String(event.body).includes('改到周五')).context),
    /原定周四交付/,
  );
  await h.sync();
  events = await h.records();
  assert.equal(h.count(events, '改到周五'), 1);
});

test('defers a discovered reply until its quoted root can be fetched', async (t) => {
  const h = await setup(t);
  const at = Date.now();
  await h.scenario({ rootPages: 19, at });
  await delay(1100);
  await h.sync();
  assert.equal(h.count(await h.records(), '改到周五'), 0);
  await h.sync();
  const events = await h.records();
  const reply = events.find((event) => String(event.body).includes('改到周五'));
  assert.ok(reply);
  assert.match(String(reply.context), /原定周四交付/);
  assert.doesNotMatch(String(reply.context), /原文不可见/);
});
