import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { setupFeishuIm } from '../support/feishu-im.mjs';

test('resets a bad discovery page token and recovers on later syncs', async (t) => {
  const h = await setupFeishuIm(t, { prefix: 'hh-feishu-recovery-' });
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
  const h = await setupFeishuIm(t, { prefix: 'hh-feishu-recovery-' });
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
  const h = await setupFeishuIm(t, { prefix: 'hh-feishu-recovery-' });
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

test('keeps the root discovery token across a transient read failure', async (t) => {
  const h = await setupFeishuIm(t, { prefix: 'hh-feishu-recovery-' });
  const at = Date.now();
  await h.scenario({ rootPages: 25, at, failRootAt: 21 });
  await delay(1100);
  await h.sync();
  const first = h.rootPageReads(await h.historyParams());
  assert.ok(first.length > 0);
  assert.ok(first.length < 21, 'first sync should stop before the failing page');
  await h.resetCommands();
  await h.sync();
  const second = h.rootPageReads(await h.historyParams());
  assert.equal(second[0].page_token, 'root-page-' + (first.length + 1));
  assert.ok(second.some((item) => item.page_token === 'root-page-21'));
  await h.resetCommands();
  await h.scenario({ rootPages: 25, at });
  await h.sync();
  const third = h.rootPageReads(await h.historyParams());
  assert.equal(
    third[0].page_token,
    'root-page-21',
    'transient failure must keep the saved discovery token',
  );
});

test('keeps a retry task through a page commit and completes it after restart', async (t) => {
  let failPublish = false;
  const h = await setupFeishuIm(t, {
    prefix: 'hh-feishu-recovery-',
    ingestBatch: (context, values, publish) => {
      if (failPublish) {
        failPublish = false;
        throw new Error('simulated interruption');
      }
      return publish(context, values);
    },
  });
  const at = Date.now();
  await h.scenario({ rootPages: 1, at, threadInaccessible: 'omt_topic' });
  await delay(2500);
  await h.sync();
  assert.equal(h.count(await h.records(), '重试第'), 0);
  failPublish = true;
  await h.scenario({ rootPages: 1, at, threadPages: 2 });
  await assert.rejects(h.sync());
  await h.restart();
  for (let i = 0; i < 5; i++) {
    await h.sync();
    const events = await h.records();
    if (h.count(events, '重试第1页') === 1 && h.count(events, '重试第2页') === 1) break;
  }
  let events = await h.records();
  assert.equal(h.count(events, '重试第1页'), 1);
  assert.equal(h.count(events, '重试第2页'), 1);
  await h.sync();
  events = await h.records();
  assert.equal(h.count(events, '重试第1页'), 1);
  assert.equal(h.count(events, '重试第2页'), 1);
});

async function quotedPage(t, total) {
  const h = await setupFeishuIm(t, { prefix: 'hh-feishu-recovery-' });
  const at = Date.now();
  await h.scenario({ rootPages: 1, at, manyRefs: total, lockedThread: true });
  await delay(1100);
  for (let i = 0; i < 8; i++) {
    await h.resetCommands();
    await h.sync();
    const calls = (await h.commands('GET')).filter((args) =>
      String(args[2]).startsWith('/open-apis/im/v1/messages'),
    );
    const discovery = calls.filter((args) => {
      if (String(args[2]).startsWith('/open-apis/im/v1/messages/')) return true;
      const params = JSON.parse(args[args.indexOf('--params') + 1]);
      return (
        (params.container_id_type === 'chat' &&
          params.container_id === 'oc_group' &&
          !params.start_time) ||
        params.container_id_type === 'thread'
      );
    });
    assert.ok(discovery.length <= 16, 'per-chat discovery requests ' + discovery.length);
    assert.ok(discovery.length <= 20, 'global discovery requests ' + discovery.length);
    if (h.count(await h.records(), '引用回复 ') === total) break;
  }
  let events = await h.records();
  assert.equal(h.count(events, '引用回复 '), total);
  await h.sync();
  events = await h.records();
  assert.equal(h.count(events, '引用回复 '), total);
  return events;
}

test('bounds per-sync quote lookups and resumes a large quoted page', async (t) => {
  const events = await quotedPage(t, 30);
  const last = events.find((event) => String(event.body).includes('引用回复 30'));
  assert.ok(last);
  assert.match(String(last.context), /原消息 30/);
});

test('continues a 19-reference page alongside a locked topic', async (t) => {
  const events = await quotedPage(t, 19);
  const first = events.find((event) => String(event.body).includes('引用回复 1'));
  assert.ok(first);
  assert.match(String(first.context), /原消息 1/);
});
