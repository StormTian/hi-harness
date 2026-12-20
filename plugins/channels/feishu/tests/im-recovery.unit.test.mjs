import assert from 'node:assert/strict';
import test from 'node:test';
import { ChannelError } from '@hi-harness/contracts';
import { collectIm } from '../dist/im.js';

const identity = { tenantKey: 'tenant', appId: 'app', openId: 'ou_me', name: 'Me' };
const group = { chat_id: 'oc_group', chat_mode: 'group', name: 'Group' };

function message(id, at, fields = {}) {
  return {
    message_id: id,
    create_time: String(at),
    msg_type: 'text',
    body: { content: JSON.stringify({ text: id }) },
    ...fields,
  };
}

function reply(id, at) {
  return message(id, at, { thread_id: 'omt_old', mentions: [{ id: 'ou_me' }] });
}

function collector(t, { initial = null, live = [], thread, publish }) {
  let checkpoint = initial;
  let now = 100_000;
  t.mock.method(Date, 'now', () => now);
  const delivered = [];
  const run = {
    signal: new AbortController().signal,
    progress() {},
    async request(op, args) {
      if (op === 'checkpoint') return structuredClone(checkpoint);
      if (op === 'priority') return { attention: [{ type: 'rule', id: 'mention-me' }], muted: [] };
      assert.equal(op, 'cli');
      if (args[1] === '+chat-list') return { data: { chats: [group], has_more: false } };
      const params = JSON.parse(args[args.indexOf('--params') + 1]);
      const items =
        params.container_id_type === 'thread'
          ? thread()
          : params.start_time
            ? live
            : [message('om_root', 1000, { thread_id: 'omt_old' })];
      return { data: { items, has_more: false } };
    },
    async commit(entry) {
      if (entry.checkpoint) checkpoint = structuredClone(entry.checkpoint);
      if (entry.events) {
        publish?.(entry.events);
        for (const event of entry.events)
          delivered.push(
            ...event.client.detail.source_conversation.messages.map((item) => item.id),
          );
      }
    },
  };
  return {
    delivered,
    checkpoint: () => checkpoint,
    setTime: (at) => {
      now = at;
    },
    sync: () => collectIm({ identity, connectedAt: 10_000 }, run),
  };
}

test('a failed flush of an earlier batch cannot mark a historical reply delivered', async (t) => {
  let interrupt = true;
  const h = collector(t, {
    live: [message('om_buffered', 85_000)],
    thread() {
      // The first batch reaches its deadline as the thread page arrives.
      if (interrupt) h.setTime(115_000);
      return [reply('om_reply', 90_000)];
    },
    publish(events) {
      if (!interrupt) return;
      interrupt = false;
      assert.equal(events[0].client.detail.message_id, 'om_buffered');
      throw new Error('interrupted flush');
    },
  });
  await assert.rejects(h.sync(), /interrupted flush/);
  h.setTime(160_000);
  await h.sync();
  await h.sync();
  assert.deepEqual(h.delivered, ['om_buffered', 'om_reply']);
});

for (const retry of [false, true]) {
  test(
    'preserves pre-upgrade batch dedup through ' + (retry ? 'a topic retry' : 'discovery'),
    async (t) => {
      let unavailable = retry;
      const h = collector(t, {
        initial: {
          owner: 'tenant:app:ou_me',
          connectedAt: 10_000,
          chats: { oc_group: 100_000 },
          // The old collector recorded only per-chat IDs, including batched replies.
          seen: { oc_group: { om_batched: 99_500 } },
        },
        thread() {
          if (unavailable) {
            unavailable = false;
            throw new ChannelError('unavailable');
          }
          return [reply('om_unseen', 99_750), reply('om_batched', 99_500)];
        },
      });
      for (const at of [160_000, 220_000, 280_000]) {
        h.setTime(at);
        await h.sync();
      }
      assert.deepEqual(h.delivered, ['om_unseen']);
      assert.ok(!JSON.stringify(h.checkpoint()).includes('om_batched'));
    },
  );
}
