import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { setupFeishuIm } from '../support/feishu-im.mjs';

test('large Feishu group first does not block a small chat on the first poll', async (t) => {
  const h = await setupFeishuIm(t, { prefix: 'hh-feishu-multi-chat-' });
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

test('a cold start delivers small chat while the large group resumes discovery', async (t) => {
  const h = await setupFeishuIm(t, { prefix: 'hh-feishu-multi-chat-', baseline: false });
  // Drop any checkpoint from the worker's initial poll so the scenario starts cold.
  await h.sync();
  await h.clearCheckpoint();
  const at = Date.now();
  await h.scenario({ rootPages: 25, at, smallChat: true });
  await delay(1100);
  await h.resetCommands();
  await h.sync();
  const firstEvents = await h.records();
  assert.equal(h.count(firstEvents, '小群新消息'), 1);
  assert.equal(h.count(firstEvents, '改到周五'), 0);
  const firstRoots = h.rootPageReads(await h.historyParams());
  assert.ok(firstRoots.length > 0);
  assert.ok(firstRoots[0].page_token === undefined);
  assert.ok(firstRoots.length < 25);
  await h.resetCommands();
  await h.sync();
  const secondRoots = h.rootPageReads(await h.historyParams());
  assert.equal(secondRoots[0].page_token, 'root-page-' + (firstRoots.length + 1));
  const secondEvents = await h.records();
  assert.equal(h.count(secondEvents, '小群新消息'), 1);
  assert.equal(h.count(secondEvents, '改到周五'), 1);
  await h.sync();
  const thirdEvents = await h.records();
  assert.equal(h.count(thirdEvents, '改到周五'), 1);
});

test('a pre-connection root reply is delivered once after restart and discovery catch-up', async (t) => {
  const h = await setupFeishuIm(t, { prefix: 'hh-feishu-multi-chat-' });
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
