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

test('large Feishu group incremental sync is not blocked by old root history', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'hh-feishu-large-group-'));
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
  const at = Date.now();
  await scenario({ rootPages: 25, at });
  await delay(1100);
  await sync();
  const firstParams = await historyParams();
  const firstRoots = rootPageReads(firstParams);
  assert.ok(firstRoots.length > 0);
  assert.ok(firstRoots.length < 25, 'first sync must not scan all historical root pages');
  assert.ok(
    firstParams.some(
      (item) =>
        item.container_id_type === 'chat' &&
        item.container_id === 'oc_group' &&
        Boolean(item.start_time),
    ),
    'group messages should use the incremental time window',
  );
  const firstEvents = await records();
  assert.equal(count(firstEvents, '增量消息'), 1);
  assert.equal(count(firstEvents, '改到周五'), 0);
  await resetCommands();
  await sync();
  const secondRoots = rootPageReads(await historyParams());
  assert.ok(secondRoots.length > 0);
  const pages = [...firstRoots, ...secondRoots].map((item) => item.page_token ?? 'first');
  assert.equal(new Set(pages).size, 25, 'discovery should resume instead of restarting');
  const secondEvents = await records();
  assert.equal(count(secondEvents, '增量消息'), 1);
  assert.equal(count(secondEvents, '改到周五'), 1);
  await resetCommands();
  await sync();
  const thirdEvents = await records();
  assert.equal(count(thirdEvents, '增量消息'), 1);
  assert.equal(count(thirdEvents, '改到周五'), 1);
});
