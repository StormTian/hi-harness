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

function deliveredIds(events) {
  return events.flatMap((event) => {
    const messages = event.client?.detail?.source_conversation?.messages;
    return Array.isArray(messages) ? messages.map((item) => item.id) : [];
  });
}

test('keeps partially delivered thread messages deduplicated after recovery', async (t) => {
  const h = await setupFeishuIm(t, { prefix: 'hh-feishu-recovery-' });
  const at = Date.now();
  await h.scenario({ rootPages: 1, at, manyRefs: 16 });
  await delay(2500);
  await h.sync();
  let events = await h.records();
  assert.equal(deliveredIds(events).filter((id) => String(id).startsWith('om_many_')).length, 14);
  await h.resetCommands();
  await h.scenario({ rootPages: 1, at, manyRefs: 16, threadInaccessible: 'omt_topic' });
  await h.sync();
  events = await h.records();
  assert.equal(deliveredIds(events).filter((id) => String(id).startsWith('om_many_')).length, 14);
  await h.scenario({
    rootPages: 1,
    at,
    manyRefs: 16,
    newChatAt: Date.now(),
    newChatText: '普通新消息',
  });
  await delay(1100);
  await h.resetCommands();
  await h.sync();
  events = await h.records();
  const replies = deliveredIds(events).filter((id) => String(id).startsWith('om_many_'));
  assert.equal(replies.length, 16);
  assert.equal(new Set(replies).size, 16);
  assert.equal(deliveredIds(events).filter((id) => id === 'om_chat_new').length, 1);
  await h.sync();
  events = await h.records();
  assert.equal(deliveredIds(events).filter((id) => String(id).startsWith('om_many_')).length, 16);
});

test('does not redeliver a reply already collected incrementally during topic retry', async (t) => {
  const h = await setupFeishuIm(t, { prefix: 'hh-feishu-recovery-' });
  const at = Date.now();
  await h.scenario({
    rootPages: 1,
    at,
    newChatAt: at,
    newChatId: 'om_thread_root',
    newChatThreadId: 'omt_topic',
    newChatMention: true,
    threadInaccessible: 'omt_topic',
    threadInaccessibleAfter: 1,
  });
  await delay(2100);
  await h.sync();
  let events = await h.records();
  assert.equal(deliveredIds(events).filter((id) => id === 'om_new').length, 1);
  const next = Date.now();
  await h.scenario({
    rootPages: 1,
    at,
    newChatAt: next,
    newChatText: '普通新消息',
  });
  await delay(1100);
  await h.sync();
  events = await h.records();
  assert.equal(deliveredIds(events).filter((id) => id === 'om_new').length, 1);
  assert.equal(deliveredIds(events).filter((id) => id === 'om_chat_new').length, 1);
});

test('keeps non-contiguous retry windows separate after a successful scan', async (t) => {
  const h = await setupFeishuIm(t, { prefix: 'hh-feishu-recovery-' });
  const at1 = Date.now();
  await h.scenario({
    rootPages: 1,
    at: at1,
    secondThread: true,
    unavailableThreads: ['omt_topic', 'omt_second'],
  });
  await h.sync();
  const at2 = Date.now();
  await h.scenario({ rootPages: 1, at: at2, secondThread: true });
  await delay(2500);
  await h.sync();
  let events = await h.records();
  assert.equal(deliveredIds(events).filter((id) => id === 'om_second_reply').length, 1);
  await h.scenario({
    rootPages: 1,
    at: at2,
    secondThread: true,
    unavailableThreads: ['omt_second'],
  });
  await h.sync();
  const next = Date.now();
  await h.scenario({
    rootPages: 1,
    at: at2,
    secondThread: true,
    newChatAt: next,
    newChatText: '普通新消息',
  });
  await delay(1100);
  await h.sync();
  events = await h.records();
  assert.equal(deliveredIds(events).filter((id) => id === 'om_second_reply').length, 1);
  assert.equal(deliveredIds(events).filter((id) => id === 'om_chat_new').length, 1);
});

test('isolates a historical thread whose page tokens loop from other discovery topics', async (t) => {
  const h = await setupFeishuIm(t, { prefix: 'hh-feishu-recovery-' });
  const at = Date.now();
  await h.scenario({
    rootPages: 1,
    at,
    secondThread: true,
    threadLoop: ['loop-a', 'loop-b'],
  });
  await delay(1100);
  for (let i = 0; i < 3; i++) await h.sync();
  assert.equal(h.count(await h.records(), '第二话题回复'), 1);
});

test('keeps incremental pagination loops from blocking other chats', async (t) => {
  const h = await setupFeishuIm(t, { prefix: 'hh-feishu-recovery-' });
  const at = Date.now();
  await h.scenario({
    rootPages: 1,
    at,
    smallChat: true,
    incrementalLoop: ['inc-a', 'inc-b'],
  });
  await delay(1100);
  await h.sync();
  assert.equal(h.count(await h.records(), '小群新消息'), 1);
  const next = Date.now();
  await h.scenario({
    rootPages: 1,
    at,
    smallChat: true,
    newChatAt: next,
    newChatText: '循环恢复后的消息',
    newChatMention: true,
  });
  await delay(1100);
  await h.sync();
  assert.equal(h.count(await h.records(), '循环恢复后的消息'), 1);
});

test('keeps unrelated group messages out of retry dedup maps', async (t) => {
  const h = await setupFeishuIm(t, { prefix: 'hh-feishu-recovery-' });
  const at = Date.now();
  await h.scenario({
    rootPages: 1,
    at,
    secondThread: true,
    unavailableThreads: ['omt_topic', 'omt_second'],
  });
  await delay(1100);
  await h.sync();
  const next = Date.now();
  await h.scenario({
    rootPages: 1,
    at,
    secondThread: true,
    newChatAt: next,
    newChatText: '无关普通消息',
    unavailableThreads: ['omt_topic', 'omt_second'],
  });
  await delay(1100);
  await h.sync();
  const checkpoint = await h.checkpoint();
  const retries = Object.values(checkpoint.threadRetries).flat();
  assert.ok(retries.length >= 2);
  assert.equal(
    retries.reduce((total, entry) => total + Object.keys(entry.seen).length, 0),
    0,
  );
  const seenIds = Object.values(checkpoint.topicSeen).flatMap((topics) =>
    Object.values(topics).flatMap((map) => Object.keys(map)),
  );
  assert.ok(!seenIds.includes('om_chat_new'));
  assert.ok(!seenIds.includes('om_latest'));
});

test('reports a looping chat list after collecting the listed chats', async (t) => {
  const h = await setupFeishuIm(t, { prefix: 'hh-feishu-recovery-' });
  const at = Date.now();
  await h.scenario({
    rootPages: 1,
    at,
    smallChat: true,
    chatListLoop: ['list-a', 'list-b'],
  });
  await delay(1100);
  await assert.rejects(h.sync(), /unavailable/);
  assert.equal(h.count(await h.records(), '小群新消息'), 1);
  assert.ok((await h.commands('+chat-list')).length <= 5);
});

test('reports an incomplete chat list as soon as the current page token repeats', async (t) => {
  const h = await setupFeishuIm(t, { prefix: 'hh-feishu-recovery-' });
  await h.scenario({ rootPages: 1, at: Date.now(), chatListRepeatAt: 17 });
  await assert.rejects(h.sync(), /unavailable/);
  assert.equal((await h.commands('+chat-list')).length, 17);
});

test('isolates an incremental thread loop from another thread in the same chat', async (t) => {
  const h = await setupFeishuIm(t, { prefix: 'hh-feishu-recovery-' });
  const at = Date.now();
  await h.scenario({
    rootPages: 1,
    at,
    incrementalThreadIds: ['omt_topic', 'omt_second'],
    threadLoop: ['loop-a', 'loop-b'],
  });
  await delay(1100);
  await h.sync();
  assert.equal(h.count(await h.records(), '第二话题回复'), 1);
});

test('advances the chat cursor and history topics while an incremental thread loops', async (t) => {
  const h = await setupFeishuIm(t, { prefix: 'hh-feishu-recovery-' });
  const at = Date.now();
  await h.scenario({
    rootPages: 1,
    at,
    secondThread: true,
    incrementalThreadIds: ['omt_topic'],
    threadLoop: ['loop-a', 'loop-b'],
  });
  await delay(1100);
  for (let i = 0; i < 3; i++) await h.sync();
  assert.equal(h.count(await h.records(), '第二话题回复'), 1);
  const checkpoint = await h.checkpoint();
  assert.ok(checkpoint.chats.oc_group > 0, 'incremental cursor should advance');
});

test('queues a failing incremental topic and keeps later chats moving', async (t) => {
  const h = await setupFeishuIm(t, { prefix: 'hh-feishu-recovery-' });
  const at = Date.now();
  await h.scenario({
    rootPages: 1,
    at,
    smallChat: true,
    incrementalThreadIds: ['omt_topic', 'omt_second'],
    threadUnavailable: 'omt_topic',
  });
  await delay(1100);
  await h.sync();
  let events = await h.records();
  assert.equal(h.count(events, '小群新消息'), 1);
  // The second root arrives after the chat's initial mention. Its reply
  // should flush that root before the buffered batch reaches its deadline.
  const second = events.find((event) => String(event.body).includes('第二话题回复'));
  assert.ok(second);
  assert.deepEqual(deliveredIds([second]).sort(), ['om_incremental_root_1', 'om_second_reply']);
  const checkpoint = await h.checkpoint();
  assert.ok(checkpoint.chats.oc_group > 0, 'incremental cursor should advance');
  assert.equal(
    checkpoint.threadRetries.oc_group?.filter((entry) => entry.thread === 'omt_topic').length,
    1,
  );
  await h.scenario({
    rootPages: 1,
    at,
    incrementalThreadIds: ['omt_topic'],
    newChatAt: Date.now(),
    newChatText: '恢复后的普通消息',
    newChatMention: true,
  });
  await delay(1100);
  for (let i = 0; i < 3; i++) {
    await h.sync();
    events = await h.records();
    if (h.count(events, '改到周五') === 1) break;
  }
  events = await h.records();
  assert.equal(h.count(events, '改到周五'), 1);
  await h.sync();
  assert.equal(h.count(await h.records(), '改到周五'), 1);
});

test('resumes a budgeted live thread after host restart while a later chat delivers immediately', async (t) => {
  const h = await setupFeishuIm(t, { prefix: 'hh-feishu-recovery-' });
  const at = Date.now();
  await h.scenario({
    rootPages: 1,
    at,
    threadPages: 6,
    smallChat: true,
    newChatAt: at,
    newChatThreadId: 'omt_topic',
    newChatMention: true,
  });
  await delay(1100);
  await h.sync();
  const first = await h.records();
  assert.equal(h.count(first, '小群新消息'), 1);
  assert.equal(h.count(first, '重试第3页'), 1);
  assert.equal(h.count(first, '重试第4页'), 0);
  const calls = await h.commands('GET');
  assert.equal(
    calls.findIndex(
      (args) =>
        args.includes('/open-apis/im/v1/messages') &&
        JSON.parse(args[args.indexOf('--params') + 1]).container_id === 'oc_small',
    ),
    8,
  );
  await h.resetCommands();
  await h.restart();
  await h.sync();
  const [resumed] = await h.historyParams();
  assert.equal(resumed.container_id, 'omt_topic');
  assert.equal(resumed.page_token, 'thread-page-4');
  const events = await h.records();
  for (let i = 1; i <= 6; i++) assert.equal(h.count(events, '重试第' + i + '页'), 1);
  assert.equal(h.count(events, '小群新消息'), 1);
});

test('resumes the failed incremental thread page after restart without retrying it in the same poll', async (t) => {
  const h = await setupFeishuIm(t, { prefix: 'hh-feishu-recovery-' });
  const at = Date.now();
  const base = { rootPages: 1, at, threadPages: 4 };
  await h.scenario({
    ...base,
    newChatAt: at,
    newChatThreadId: 'omt_topic',
    newChatMention: true,
    failThreadPageAt: 4,
  });
  await delay(2100);
  const pages = async () =>
    (await h.historyParams())
      .filter((params) => params.container_id === 'omt_topic')
      .map((params) => params.page_token);
  await h.sync();
  assert.deepEqual(await pages(), [undefined, 'thread-page-2', 'thread-page-3', 'thread-page-4']);
  assert.equal(h.count(await h.records(), '重试第4页'), 0);
  await h.resetCommands();
  await h.scenario(base);
  await h.restart();
  await h.sync();
  assert.equal((await pages())[0], 'thread-page-4');
  assert.equal(h.count(await h.records(), '重试第4页'), 1);
  await h.sync();
  const events = await h.records();
  for (let i = 1; i <= 4; i++) assert.equal(h.count(events, '重试第' + i + '页'), 1);
  assert.equal((await h.checkpoint()).threadRetries.oc_group, undefined);
});

test('reports an incremental outage only after trying all chats and recovers without skipping messages', async (t) => {
  const h = await setupFeishuIm(t, { prefix: 'hh-feishu-recovery-' });
  const base = { rootPages: 1, at: Date.now(), smallChat: true };
  const before = await h.checkpoint();
  await h.scenario({ ...base, unavailableChats: ['oc_group'], invalidChats: ['oc_small'] });
  await delay(1100);
  await assert.rejects(h.sync(), /unavailable/);
  assert.deepEqual(
    (await h.historyParams()).map((params) => params.container_id),
    ['oc_group', 'oc_small'],
  );
  assert.deepEqual((await h.checkpoint()).chats, before.chats);
  await h.scenario({ ...base, unavailableChats: ['oc_group'] });
  await h.sync();
  assert.equal(h.count(await h.records(), '小群新消息'), 1);
  assert.equal((await h.checkpoint()).chats.oc_group, before.chats.oc_group);
  await h.scenario(base);
  await h.sync();
  const events = await h.records();
  assert.equal(h.count(events, '增量消息'), 1);
  assert.equal(h.count(events, '小群新消息'), 1);
});

test('detects a long looping page-token cycle in historical topics', async (t) => {
  const h = await setupFeishuIm(t, { prefix: 'hh-feishu-recovery-' });
  const at = Date.now();
  const loop = Array.from({ length: 33 }, (_, i) => 'loop-' + i);
  await h.scenario({ rootPages: 1, at, secondThread: true, threadLoop: loop });
  await delay(1100);
  for (let i = 0; i < 8; i++) {
    await h.sync();
    if (h.count(await h.records(), '第二话题回复') === 1) break;
  }
  assert.equal(h.count(await h.records(), '第二话题回复'), 1);
  const reads = (await h.historyParams()).filter(
    (params) => params.container_id_type === 'thread' && params.container_id === 'omt_topic',
  );
  assert.ok(reads.length < 100, 'thread reads ' + reads.length);
});

test('bounds incremental reads even when the page-token cycle spans multiple polls', async (t) => {
  const h = await setupFeishuIm(t, { prefix: 'hh-feishu-recovery-' });
  const at = Date.now();
  const loop = Array.from({ length: 33 }, (_, i) => 'inc-loop-' + i);
  await h.scenario({ rootPages: 1, at, smallChat: true, incrementalLoop: loop });
  await delay(1100);
  await h.sync();
  assert.equal(h.count(await h.records(), '小群新消息'), 1);
  const reads = (await h.historyParams()).filter(
    (params) =>
      params.container_id_type === 'chat' &&
      params.container_id === 'oc_group' &&
      params.start_time,
  );
  assert.equal(reads.length, 8);
});

test('trims group dedup ids while historical root discovery stays stalled', async (t) => {
  const h = await setupFeishuIm(t, { prefix: 'hh-feishu-recovery-' });
  const at1 = Date.now();
  for (let i = 1; i <= 4; i++) {
    await delay(1000 - (Date.now() % 1000) + 50);
    const boundary = Math.floor(Date.now() / 1000) * 1000;
    await h.scenario({
      rootPages: 1,
      at: at1,
      rootUnavailable: true,
      newChatAt: boundary,
      newChatId: 'om_round_' + i,
      newChatText: '轮次消息 ' + i,
      newChatMention: true,
    });
    await h.sync();
  }
  let events = await h.records();
  for (let i = 1; i <= 4; i++) assert.equal(h.count(events, '轮次消息 ' + i), 1);
  const checkpoint = await h.checkpoint();
  const seen = checkpoint.seen.oc_group ?? {};
  assert.ok(!Object.hasOwn(seen, 'om_round_1'), 'stale group id was kept');
  assert.ok(Object.hasOwn(seen, 'om_round_4'), 'recent group id was trimmed');
  assert.ok(Object.keys(seen).length <= 3, 'group seen ids ' + Object.keys(seen).length);
  await h.sync();
  events = await h.records();
  for (let i = 1; i <= 4; i++) assert.equal(h.count(events, '轮次消息 ' + i), 1);
});

test('isolates a thread whose page token keeps repeating from other discovery topics', async (t) => {
  const h = await setupFeishuIm(t, { prefix: 'hh-feishu-recovery-' });
  const at = Date.now();
  await h.scenario({
    rootPages: 1,
    at,
    secondThread: true,
    threadPages: 2,
    threadRepeatAt: 1,
  });
  await delay(1100);
  for (let i = 0; i < 3; i++) await h.sync();
  const events = await h.records();
  assert.equal(h.count(events, '重试第1页'), 1);
  assert.equal(h.count(events, '第二话题回复'), 1);
});

test('isolates a thread whose reads keep failing from other discovery topics', async (t) => {
  const h = await setupFeishuIm(t, { prefix: 'hh-feishu-recovery-' });
  const at = Date.now();
  await h.scenario({
    rootPages: 1,
    at,
    secondThread: true,
    threadUnavailable: 'omt_topic',
  });
  await delay(1100);
  for (let i = 0; i < 3; i++) await h.sync();
  assert.equal(h.count(await h.records(), '第二话题回复'), 1);
});

test('isolates a thread whose later page keeps failing from other topics', async (t) => {
  const h = await setupFeishuIm(t, { prefix: 'hh-feishu-recovery-' });
  const at = Date.now();
  await h.scenario({
    rootPages: 1,
    at,
    secondThread: true,
    threadPages: 2,
    failThreadPageAt: 2,
  });
  await delay(1100);
  for (let i = 0; i < 3; i++) await h.sync();
  const events = await h.records();
  assert.equal(h.count(events, '重试第1页'), 1);
  assert.equal(h.count(events, '第二话题回复'), 1);
});

test('propagates an authorization failure from historical reads', async (t) => {
  const h = await setupFeishuIm(t, { prefix: 'hh-feishu-recovery-' });
  await h.scenario({ rootPages: 1, at: Date.now(), rootUnauthorized: true });
  await delay(1100);
  await assert.rejects(h.sync(), /unauthorized/);
});

test('propagates a publication failure triggered during a historical read', async (t) => {
  let failPublish = false;
  const h = await setupFeishuIm(t, {
    prefix: 'hh-feishu-recovery-',
    ingestBatch: (context, values, publish) => {
      if (failPublish && values.some((event) => String(event.body).includes('普通新消息'))) {
        failPublish = false;
        throw new Error('simulated publish failure');
      }
      return publish(context, values);
    },
  });
  const at = Date.now();
  await h.scenario({
    rootPages: 1,
    at,
    newChatAt: at + 1,
    newChatText: '普通新消息',
    rootUnavailable: true,
  });
  await delay(1100);
  failPublish = true;
  await assert.rejects(h.sync(), /simulated publish failure/);
});
