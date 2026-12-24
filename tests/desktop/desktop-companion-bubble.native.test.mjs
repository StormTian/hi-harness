import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { buildNativeCompanion } from '../support/native-companion.mjs';
import { cp, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { bundlePetFixture, petFixture } from '../support/pet-fixture.mjs';

const enabled = process.platform === 'darwin' && process.env.HH_NATIVE_COMPANION_UI === '1';
const exec = promisify(execFile);
let directory;
let binary;

// A cold Swift module cache must not consume the interaction timeout.
test.before(
  async (t) => {
    if (!enabled) return;
    directory = await mkdtemp(join(tmpdir(), 'hh-companion-transport-'));
    binary = await buildNativeCompanion({
      directory,
      name: 'CompanionAcceptance',
      identifier: 'dev.hh.companion-acceptance.' + randomUUID(),
      source: 'tests/desktop/native-companion-transport.swift',
      signal: t.signal,
      async resources(path) {
        await bundlePetFixture(join(path, 'companion/default-pet'));
        await cp('apps/desktop/public/hh-app-icon.png', join(path, 'HHStatusIcon.png'));
      },
    });
  },
  { timeout: 90000 },
);
test.after(async () => {
  if (directory) await rm(directory, { recursive: true, force: true });
});

test(
  'native companion only opens Main Chat from the bell when the inbox is empty',
  {
    skip: !enabled,
    timeout: 60000,
  },
  async (t) => {
    for (const locale of ['zh-CN', 'en']) {
      const home = await mkdtemp(join(directory, 'bell-'));
      await exec(binary, ['--bell', locale], {
        signal: t.signal,
        env: { ...process.env, HOME: home, CFFIXED_USER_HOME: home },
      });
    }
  },
);

test(
  'native companion only speaks in background, opens and reads items, and isolates a PA switch',
  {
    skip: !enabled,
    timeout: 90000,
  },
  async (t) => {
    const { createServer } = await import('node:http');
    const { createRequire } = await import('node:module');
    const require = createRequire(new URL('../../packages/gateway/package.json', import.meta.url));
    const { WebSocketServer } = require('ws');
    const requests = [];
    const sent = [];
    let phase = 0;
    let approved = false;
    let failLookup = true;
    let reconnectItems;
    const connected = Promise.withResolvers();
    const quiet = Promise.withResolvers();
    let heldRead;
    const revealed = Promise.withResolvers();
    const pendingChat = Promise.withResolvers();
    let notificationsOffline = false;
    const delivery = (state) => ({
      state,
      claim: Promise.withResolvers(),
      receipt: Promise.withResolvers(),
    });
    const outputs = {
      fast: delivery('accepted'),
      slow: delivery('failed'),
      malformed: delivery('failed'),
      brokenText: delivery('failed'),
      shown: delivery('accepted'),
      focus1: delivery('accepted'),
      focus2: delivery('accepted'),
      focus3: delivery('accepted'),
      resumed: delivery('accepted'),
      interrupted: delivery('failed'),
      preference: delivery('failed'),
    };
    const invalidate = async (cursor) =>
      (await connected.promise).send(JSON.stringify({ type: 'invalidate', cursor }));
    const { item: bundled } = await petFixture();
    const locale = process.env.HH_NATIVE_COMPANION_LOCALE === 'en' ? 'en' : 'zh-CN';
    const item = (key, action = false, conversationId = 'first-chat') => ({
      key,
      kind: action ? 'approval' : 'result',
      ...(key === 'second-approval' && { runId: 'r2', approvalId: 'a2' }),
      conversationId,
      title: 'fixture',
      summary: '外部原文 / R&D',
      ...(key === 'approval'
        ? { presentation: { source: 'side', conversationTitle: '团队 <Ops>', variant: 'approval' } }
        : {}),
      createdAt: '2026-11-04T10:00:00Z',
      requiresAction: action,
      systemNotification: key !== 'history',
    });
    const errors = (conversationId) =>
      phase >= 10
        ? ['failed', 'unknown'].map((kind) => ({
            ...item('dismiss-' + kind, true, conversationId),
            kind,
          }))
        : [];
    const managed = (id) => ({
      ...item('output:' + id, false, 'second-chat'),
      outputRequestId: id,
      outputChannels: ['companion_bubble', 'desktop_notification'],
    });
    const server = createServer(async (req, res) => {
      requests.push({ path: req.url, agent: req.headers['x-agent-id'] });
      assert.equal(req.headers.authorization, 'Bearer companion-fixture-token');
      res.setHeader('Content-Type', 'application/json');
      if (req.url === '/v1/pets?petApiVersion=1')
        return res.end(
          JSON.stringify({
            petApiVersion: 1,
            revision: '1',
            defaultPetId: bundled.id,
            items: [bundled],
          }),
        );
      if (req.url === '/fixture/disconnect') {
        for (const socket of sockets.clients) socket.terminate();
        reconnectItems = [
          { ...item('missed'), outputRequestId: 'missed', outputChannels: ['companion_bubble'] },
        ];
        // Return the acknowledgement after recovery, not during a transient offline state.
        await connected.promise;
        return res.end('{}');
      }
      if (req.url.startsWith('/fixture/hold-read/')) {
        const key = req.url.split('/').at(-1);
        heldRead = Promise.withResolvers();
        reconnectItems = [item(key), managed(key + '-managed')];
        if (key === 'results') reconnectItems.push(item('still-urgent', true));
        await invalidate(key);
        await heldRead.promise;
        return res.end('{}');
      }
      if (req.url === '/fixture/release-read') {
        const release = await heldRead.promise;
        heldRead = undefined;
        release();
        return res.end('{}');
      }
      if (req.url === '/fixture/preferences') {
        reconnectItems = [managed('preference'), managed('queued')];
        await invalidate('preferences');
        await outputs.preference.claim.promise;
        return res.end('{}');
      }
      if (req.url === '/fixture/blurred') {
        (await pendingChat.promise).end(JSON.stringify({ messageId: 'accepted' }));
        return res.end('{}');
      }
      if (req.url === '/fixture/revealed') {
        revealed.resolve();
        return res.end('{}');
      }
      if (req.url === '/fixture/slow') {
        // A claim crosses into quiet hours. Even if sync coalesces the silent
        // snapshot, a new offer for the same unread key can be claimed once.
        const fast = managed('fast');
        reconnectItems = [fast];
        await invalidate('before-quiet');
        await quiet.promise;
        fast.outputOffer = 1;
        reconnectItems = [item('urgent', true), fast, managed('slow')];
        await invalidate('slow');
        await outputs.fast.claim.promise;
        // The output service publishes unknown_outcome before returning the claim.
        fast.outputChannels = [];
        fast.systemNotification = false;
        await invalidate('claimed');
        return res.end('{}');
      }
      if (req.url === '/fixture/resolve') {
        reconnectItems = [item('live')];
        await invalidate('resolve');
        return res.end('{}');
      }
      if (req.url === '/fixture/interrupt') {
        reconnectItems = [
          managed('malformed'),
          managed('brokenText'),
          managed('shown'),
          managed('interrupted'),
        ];
        await invalidate('interrupt');
        await outputs.interrupted.claim.promise;
        return res.end('{}');
      }
      const release = /^\/fixture\/release\/(fast|slow|interrupted|preference)$/.exec(req.url);
      if (release) {
        const id = release[1];
        const output = outputs[id];
        (await output.claim.promise).end(JSON.stringify({ deliveryId: id }));
        await output.receipt.promise;
        if (id === 'fast') {
          await outputs.slow.claim.promise;
          reconnectItems.find((i) => i.outputRequestId === id).outputChannels = [
            'companion_bubble',
          ];
          await invalidate('accepted');
        }
        return res.end('{}');
      }
      const route = /^\/v1\/outputs\/([^/]+)\/(claim|receipt)$/.exec(req.url);
      if (route && Object.hasOwn(outputs, route[1])) {
        const [, id, operation] = route;
        const output = outputs[id];
        let body = '';
        for await (const chunk of req) body += chunk;
        if (operation === 'claim') {
          assert.deepEqual(JSON.parse(body), { channelId: 'companion_bubble' });
          if (id === 'fast' && !reconnectItems.find((i) => i.outputRequestId === id)?.outputOffer) {
            res.end('{}');
            quiet.resolve();
            return;
          }
          output.claim.resolve(res);
          if (id === 'malformed') res.end(JSON.stringify({ deliveryId: id, preview: null }));
          if (id === 'brokenText') res.end(JSON.stringify({ deliveryId: id, preview: '\ud800' }));
          if (id === 'shown' || id.startsWith('focus') || id === 'resumed')
            res.end(JSON.stringify({ deliveryId: id }));
          return;
        }
        assert.deepEqual(JSON.parse(body), { deliveryId: id, state: output.state });
        output.receipt.resolve();
        return res.end('{}');
      }
      if (req.url.startsWith('/fixture/focus/')) {
        const id = req.url.split('/').at(-1);
        if (id === 'focus1') reconnectItems = [];
        reconnectItems.push({
          ...managed(id),
          conversationId: id === 'suppressed' ? 'other-chat' : 'second-chat',
        });
        if (id === 'settings') reconnectItems.push(item('covered-approval', true, 'second-chat'));
        await invalidate(id);
        return res.end('{}');
      }
      if (req.url === '/fixture/offline') {
        notificationsOffline = true;
        await invalidate('offline');
        return res.end('{}');
      }
      if (req.url === '/v1/notifications' && req.headers['x-agent-id'] === 'second') {
        await revealed.promise;
        if (notificationsOffline) {
          res.writeHead(503);
          return res.end('{"error":"unavailable"}');
        }
      }
      if (req.url === '/v1/notifications' && heldRead)
        await new Promise((release) => heldRead.resolve(release));
      if (req.url === '/v1/notifications' && reconnectItems)
        return res.end(
          JSON.stringify({
            cursor: 'reconnect',
            runningCount: 0,
            queuedCount: 0,
            items: reconnectItems,
          }),
        );
      if (req.url === '/v1/auth/session')
        res.end(
          JSON.stringify({
            account: { tenantId: 't', accountId: 'alice' },
            agent: { agentId: req.headers['x-agent-id'], name: 'hi bot' },
          }),
        );
      else if (req.url === '/v1/chat/conversations/main') {
        assert.equal(req.headers['x-agent-id'], 'second');
        if (failLookup) {
          failLookup = false;
          res.writeHead(503);
          return res.end('{"error":"unavailable"}');
        }
        res.end(JSON.stringify({ conversationId: 'second-main' }));
      } else if (req.url === '/v1/chat/conversations/second-main/messages?response=receipt') {
        assert.equal(req.method, 'POST');
        assert.equal(req.headers['x-agent-id'], 'second');
        let body = '';
        req.on('data', (chunk) => (body += chunk));
        req.on('end', () => {
          const message = JSON.parse(body);
          if (message.text === 'rejected') {
            res.writeHead(400);
            return res.end('{"error":"invalid_request"}');
          }
          const expected = [
            '你好 / hello',
            '你好 / hello',
            'follow up',
            'switch away',
            'notifications offline',
          ];
          assert.equal(message.text, expected[sent.length]);
          assert.ok(message.clientMessageId);
          sent.push(message.clientMessageId);
          if (message.text === 'switch away') return pendingChat.resolve(res);
          if (sent.length === 1) failLookup = true;
          res.end(JSON.stringify(sent.length === 1 ? {} : { messageId: 'accepted' }));
        });
      } else if (req.url === '/v1/runtime-profiles/quotas') {
        res.end(
          JSON.stringify([
            {
              profileId: 'local',
              kind: 'codex',
              limits: [
                { windowMinutes: 300, remainingPercent: 83 },
                { windowMinutes: 10080, remainingPercent: 12, resetsAt: 1893456000 },
              ],
            },
            { profileId: 'other', kind: 'claude-code', limits: [] },
          ]),
        );
      } else if (req.url === '/v1/chat/conversations/second-chat/approvals?runId=r2') {
        res.end(
          JSON.stringify({
            runId: 'r2',
            requests: [
              {
                id: 'a2',
                source: 'native',
                scope: 'run',
                continuation: 'same-run',
                kind: 'command',
                details: { command: 'pwd', cwd: '/tmp' },
              },
            ],
          }),
        );
      } else if (req.url === '/v1/chat/conversations/second-chat/approvals') {
        assert.equal(req.headers['x-agent-id'], 'second');
        assert.equal(req.method, 'POST');
        let body = '';
        req.on('data', (chunk) => (body += chunk));
        req.on('end', () => {
          assert.deepEqual(JSON.parse(body), { runId: 'r2', approvalId: 'a2', decision: 'allow' });
          assert.equal(approved, false);
          approved = true;
          res.end(JSON.stringify({ status: 'accepted' }));
        });
      } else if (req.url === '/v1/outputs/quick-output/claim')
        res.end(JSON.stringify({ deliveryId: 'quick-delivery', preview: '  Private\n preview  ' }));
      else if (req.url === '/v1/outputs/quick-output/receipt') {
        let body = '';
        req.on('data', (chunk) => (body += chunk));
        req.on('end', () => {
          assert.deepEqual(JSON.parse(body), { deliveryId: 'quick-delivery', state: 'accepted' });
          res.end('{}');
        });
      } else if (req.url === '/fixture/advance') {
        phase++;
        for (const socket of sockets.clients)
          socket.send(
            JSON.stringify({
              type: 'invalidate',
              cursor: 'phase-' + phase,
              conversationIds: ['first-chat'],
            }),
          );
        res.end('{}');
      } else
        res.end(
          JSON.stringify({
            cursor: 'phase-' + phase,
            runningCount: req.headers['x-agent-id'] === 'second' ? 0 : 1,
            queuedCount: 0,
            activeWork:
              req.headers['x-agent-id'] === 'second'
                ? []
                : [{ id: 'active-work', title: '整理周报', goalId: 'weekly' }],
            items:
              req.headers['x-agent-id'] === 'second'
                ? [
                    ...(approved ? [] : [item('second-approval', true, 'second-chat')]),
                    ...(phase === 3 ? [item('second-history', false, 'second-chat')] : []),
                    ...errors('second-chat'),
                    ...(phase >= 4 ? [item('second-fresh-approval', true, 'second-chat')] : []),
                    ...(phase >= 5 ? [item('second-next-approval', true, 'second-chat')] : []),
                    ...(phase >= 6
                      ? [
                          {
                            ...item('second-quick-result', false, 'second-chat'),
                            presentation: {
                              source: 'side',
                              conversationTitle: '  检查链接\n可访问性  ',
                              variant: 'result',
                            },
                            systemNotification: false,
                            outputRequestId: 'quick-output',
                            outputChannels: ['companion_bubble'],
                          },
                        ]
                      : []),
                    ...(phase >= 7 ? [item('second-later-result', false, 'second-chat')] : []),
                    ...(phase >= 9
                      ? [{ ...item('goal-b-new', false, 'goal-b-chat'), goalId: 'goal-b' }]
                      : []),
                    ...(phase >= 8
                      ? [
                          { ...item('goal-a-one', false, 'goal-a-chat'), goalId: 'goal-a' },
                          { ...item('goal-a-two', false, 'goal-a-chat'), goalId: 'goal-a' },
                          { ...item('goal-b-one', false, 'goal-b-chat'), goalId: 'goal-b' },
                          {
                            ...item('side-chat-result', false, 'side-chat'),
                            conversationPurpose: 'history',
                          },
                          {
                            ...item('goal-report', false, 'second-chat'),
                            messageId: 'report-message',
                          },
                        ]
                      : []),
                  ]
                : [
                    item('history'),
                    ...errors('first-chat'),
                    ...(phase >= 1 ? [item('fresh'), item('approval', true)] : []),
                    ...(phase >= 2
                      ? [
                          item('result-a'),
                          {
                            ...item('result-b'),
                            summary: 'Most recent reply',
                            createdAt: '2026-11-04T10:00:00.001Z',
                          },
                        ]
                      : []),
                    ...(phase >= 3 ? [item('result-c'), item('another-approval', true)] : []),
                  ],
          }),
        );
    });
    const sockets = new WebSocketServer({ server });
    sockets.on('connection', (socket) =>
      socket.on('message', (raw) => {
        const input = JSON.parse(raw.toString());
        if (input.type !== 'auth') return;
        assert.equal(input.token, 'companion-fixture-token');
        assert.equal(input.mode, 'invalidate');
        socket.send(
          JSON.stringify({
            type: 'ready',
            protocolVersion: 1,
            accountId: 'alice',
            agentId: input.agentId,
          }),
        );
        if (reconnectItems) {
          assert.equal(input.cursor, 'reconnect');
          connected.resolve(socket);
        }
        // An advance can race the subscription between the initial HTTP read and WS auth.
        const cursor = 'phase-' + phase;
        if (!reconnectItems && input.cursor !== cursor)
          socket.send(
            JSON.stringify({ type: 'invalidate', cursor, conversationIds: ['first-chat'] }),
          );
      }),
    );
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    t.after(async () => {
      for (const socket of sockets.clients) socket.terminate();
      await new Promise((resolve) => sockets.close(resolve));
      await new Promise((resolve) => server.close(resolve));
    });
    const origin = 'http://127.0.0.1:' + server.address().port;
    const preferences = join(directory, 'pets', createHash('sha256').update(origin).digest('hex'));
    await mkdir(preferences, { recursive: true });
    await writeFile(join(preferences, 'selection.json'), '{"desiredPetId":"removed"}');
    await writeFile(join(directory, 'startup-pet.json'), '{"frames":[],"durationsMs":[]}');
    const result = await exec(binary, [origin, directory, locale], {
      signal: t.signal,
      env: { ...process.env, HOME: directory, CFFIXED_USER_HOME: directory },
    });
    assert.match(result.stdout, /native companion transport passed/);
    assert.equal(
      requests.filter((r) => r.path === '/v1/outputs/quick-output/claim' && r.agent === 'second')
        .length,
      1,
    );
    assert.equal(
      requests.filter((r) => r.path === '/v1/outputs/quick-output/receipt' && r.agent === 'second')
        .length,
      1,
    );
    assert.ok(requests.some((r) => r.path === '/v1/notifications' && r.agent === 'second'));
    assert.ok(approved);
    for (const id of Object.keys(outputs)) {
      for (const op of ['claim', 'receipt']) {
        const path = '/v1/outputs/' + id + '/' + op;
        assert.equal(
          requests.filter((r) => r.path === path && r.agent === 'second').length,
          id === 'fast' && op === 'claim' ? 2 : 1,
          path,
        );
      }
    }
    assert.equal(sent.length, 5);
    assert.equal(sent[0], sent[1]);
    assert.equal(new Set(sent).size, 4);
    assert.deepEqual(
      requests.filter((r) => r.path === '/v1/runtime-profiles/quotas').map((r) => r.agent),
      ['second', 'second'],
    );
    // Includes conversation reads and restoring dismissed errors across identity switches.
    for (const id of [
      'missed',
      'mute-managed',
      'paused-managed',
      'foreground-managed',
      'suppressed',
      'settings',
      'results-managed',
      'queued',
    ])
      assert.ok(!requests.some((r) => r.path === '/v1/outputs/' + id + '/claim'), id);
    const beforeDisconnect = requests.slice(
      0,
      requests.findIndex((r) => r.path === '/fixture/disconnect'),
    );
    assert.ok(
      beforeDisconnect.filter((r) => r.path === '/v1/notifications').length <= 20,
      'native refresh must coalesce changes instead of polling',
    );
  },
);
