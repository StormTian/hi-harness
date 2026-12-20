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

function mention(id, at, fields = {}) {
  return message(id, at, { mentions: [{ id: 'ou_me' }], ...fields });
}

function reply(id, at) {
  return mention(id, at, { thread_id: 'omt_old' });
}

function collector(t, { initial = null, live = [], thread, publish, history, chats = [group] }) {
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
      if (args[1] === '+chat-list') return { data: { chats, has_more: false } };
      const params = JSON.parse(args[args.indexOf('--params') + 1]);
      if (history) return { data: history(params, args[2]) };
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

function page(items, token) {
  return { items, has_more: !!token, page_token: token };
}

test('bounds a live backlog before the next chat and resumes the same window after restart', async (t) => {
  const requests = [];
  const direct = { chat_id: 'oc_dm', chat_mode: 'p2p' };
  const h = collector(t, {
    chats: [group, direct],
    history(params) {
      if (!params.start_time) return page([]);
      requests.push(params);
      if (params.container_id === direct.chat_id) return page([mention('direct', 90_000)]);
      if (Number(params.start_time) > 80) return page([mention('later', 140_000)]);
      const n = Number(params.page_token ?? 1);
      return page([mention('live-' + n, 80_000 + n)], n < 10 ? String(n + 1) : undefined);
    },
  });
  await h.sync();
  assert.equal(requests[8].container_id, direct.chat_id);
  assert.equal(h.delivered.at(-1), 'direct');
  assert.equal(h.delivered.length, 9);
  h.setTime(170_000);
  await h.sync();
  assert.deepEqual(requests[9], { ...requests[0], page_token: '9' });
  assert.deepEqual(h.delivered.slice(9), ['live-9', 'live-10']);
  h.setTime(240_000);
  await h.sync();
  assert.ok(Number(requests[12].start_time) > Number(requests[0].start_time));
  assert.deepEqual(h.delivered.slice(11), ['later']);
});

test('recovers a rejected live token without replaying accepted messages or moving the window', async (t) => {
  const requests = [];
  const h = collector(t, {
    history(params) {
      if (!params.start_time) return page([]);
      requests.push(params);
      if (params.page_token === 'expired') throw new ChannelError('unavailable');
      if (params.page_token === 'fresh') return page([mention('second', 90_000)]);
      return page([mention('first', 80_000)], requests.length === 1 ? 'expired' : 'fresh');
    },
  });
  await assert.rejects(h.sync(), { code: 'unavailable' });
  h.setTime(160_000);
  await assert.rejects(h.sync(), { code: 'unavailable' });
  h.setTime(220_000);
  await h.sync();
  assert.deepEqual(
    requests.map((p) => p.page_token),
    [undefined, 'expired', 'expired', undefined, 'fresh'],
  );
  assert.deepEqual(requests[3], requests[0]);
  assert.deepEqual(h.delivered, ['first', 'second']);
});

test('carries a partially quoted live page through a pause without refetching resolved quotes', async (t) => {
  const refs = [];
  const items = Array.from({ length: 5 }, (_, i) =>
    mention('m' + i, 80_000 + i, { parent_id: 'parent' + i, root_id: 'root' + i }),
  );
  const h = collector(t, {
    history(params, path) {
      if (!params.container_id) {
        const id = path.split('/').at(-1);
        refs.push(id);
        return page([message(id, 1000)]);
      }
      return page(params.start_time ? items : []);
    },
  });
  await h.sync();
  assert.equal(refs.length, 7);
  assert.deepEqual(h.delivered, ['m0', 'm1', 'm2']);
  h.setTime(160_000);
  await h.sync();
  assert.equal(refs.length, 10);
  assert.equal(new Set(refs).size, 10);
  assert.deepEqual(h.delivered, ['m0', 'm1', 'm2', 'm3', 'm4']);
});

test('detects a live token cycle longer than one poll and restarts at the last watermark', async (t) => {
  const starts = [];
  let reads = 0;
  const h = collector(t, {
    history(params) {
      if (!params.start_time) return page([]);
      if (!params.page_token) starts.push(params.start_time);
      if (starts.length === 2) return page([mention('recovered', 85_000)]);
      reads++;
      return page([], String((Number(params.page_token ?? -1) + 1) % 33));
    },
  });
  let failed = false;
  for (let i = 0; i < 14 && !failed; i++) {
    h.setTime(100_000 + i * 30_000);
    try {
      await h.sync();
    } catch (error) {
      assert.equal(error.code, 'unavailable');
      failed = true;
    }
  }
  assert.ok(failed && reads >= 33 && reads < 100);
  await h.sync();
  assert.equal(starts.length, 2);
  assert.equal(starts[1], starts[0]);
  assert.deepEqual(h.delivered, ['recovered']);
});

for (const target of ['root', 'thread']) {
  test(
    'restarts a persistently rejected ' + target + ' token in the original window',
    async (t) => {
      const first = reply('first', 85_000);
      const last = reply('last', 80_000);
      const root = message('root', 1000, { thread_id: 'omt_old' });
      const requests = [];
      const h = collector(t, {
        history(params) {
          if (params.start_time) return page([]);
          const isThread = params.container_id_type === 'thread';
          if (target === 'thread' && !isThread) return page([root]);
          if (target === 'root' && isThread) return page([last]);
          requests.push(params);
          if (params.page_token === 'expired') throw new ChannelError('unavailable');
          if (params.page_token === 'fresh') return page([isThread ? last : root]);
          return page(isThread ? [first] : [], requests.length === 1 ? 'expired' : 'fresh');
        },
      });
      for (const at of [100_000, 160_000, 220_000, 280_000]) {
        h.setTime(at);
        await h.sync();
      }
      assert.deepEqual(
        requests.slice(0, 3).map((p) => p.page_token),
        [undefined, 'expired', 'expired'],
      );
      assert.deepEqual(requests[3], requests[0]);
      assert.deepEqual(h.delivered, target === 'root' ? ['last'] : ['first', 'last']);
    },
  );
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
