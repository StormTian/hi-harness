import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { setupFeishuIm } from '../support/feishu-im.mjs';

test('large Feishu group incremental sync is not blocked by old root history', async (t) => {
  const h = await setupFeishuIm(t, { prefix: 'hh-feishu-large-group-' });
  const at = Date.now();
  await h.scenario({ rootPages: 25, at });
  await delay(1100);
  await h.sync();
  const firstParams = await h.historyParams();
  const firstRoots = h.rootPageReads(firstParams);
  assert.ok(firstRoots.length > 0);
  assert.ok(firstRoots.length <= 16, 'one group should stay within its discovery budget');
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
  const firstEvents = await h.records();
  assert.equal(h.count(firstEvents, '增量消息'), 1);
  assert.equal(h.count(firstEvents, '改到周五'), 0);
  await h.resetCommands();
  await h.sync();
  const secondRoots = h.rootPageReads(await h.historyParams());
  assert.ok(secondRoots.length > 0);
  const pages = [...firstRoots, ...secondRoots].map((item) => item.page_token ?? 'first');
  assert.equal(new Set(pages).size, 25, 'discovery should resume instead of restarting');
  const secondEvents = await h.records();
  assert.equal(h.count(secondEvents, '增量消息'), 1);
  assert.equal(h.count(secondEvents, '改到周五'), 1);
  await h.resetCommands();
  await h.sync();
  const thirdEvents = await h.records();
  assert.equal(h.count(thirdEvents, '增量消息'), 1);
  assert.equal(h.count(thirdEvents, '改到周五'), 1);
});
