import assert from 'node:assert/strict';
import { test } from 'node:test';
import { WebSocketServer } from 'ws';
import { Harness } from '@hi-harness/harness-adapter';
import { OpenClawDriver } from '@hi-harness/harness-driver-openclaw';
async function gateway(action, run, hello = {}) {
  const server = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise((r) => server.once('listening', r));
  const requests = [];
  server.on('connection', (socket) => {
    const send = (value) => socket.send(JSON.stringify(value));
    send({
      type: 'event',
      event: 'connect.challenge',
      payload: { nonce: 'synthetic_nonce', ts: Date.now() },
    });
    socket.on('message', async (bytes) => {
      const request = JSON.parse(bytes.toString());
      requests.push(request);
      const reply = (result) => send({ type: 'res', id: request.id, ok: true, payload: result });
      if (request.method === 'connect') {
        assert.equal(request.params.auth.token, 'synthetic');
        reply({
          type: 'hello-ok',
          protocol: 3,
          server: { version: 'synthetic', connId: 'one' },
          features: {
            methods: ['sessions.create', 'chat.send', 'chat.abort'],
            events: ['chat', 'agent'],
          },
          auth: { scopes: ['operator.read', 'operator.write'] },
          ...hello,
          snapshot: {},
          policy: { maxPayload: 524288, maxBufferedBytes: 524288, tickIntervalMs: 30000 },
        });
      } else await action(request, reply, send);
    });
  });
  let h;
  try {
    h = new Harness(
      new OpenClawDriver({
        url: 'ws://127.0.0.1:' + server.address().port,
        token: 'synthetic',
        timeoutMs: 1000,
        agentId: 'work',
      }),
    );
    await run(h, requests);
  } finally {
    await h?.dispose();
    for (const client of server.clients) client.terminate();
    await new Promise((r) => server.close(r));
  }
}
test('OpenClaw retains a late exact terminal event for read-only reconciliation', async () => {
  let deliver;
  let runId;
  await gateway(
    (request, reply, send) => {
      if (request.method === 'sessions.create') {
        reply({ key: request.params.key, sessionId: 'native_uuid' });
        return;
      }
      assert.equal(request.method, 'chat.send');
      runId = request.params.idempotencyKey;
      deliver = (sessionKey = request.params.sessionKey) => {
        send({
          type: 'event',
          event: 'agent',
          payload: {
            runId,
            sessionKey,
            stream: 'assistant',
            data: { itemId: 'late-answer', text: 'late result' },
          },
        });
        send({
          type: 'event',
          event: 'chat',
          payload: {
            runId,
            sessionKey,
            state: 'final',
            message: { content: 'earlier update\n\nlate result' },
          },
        });
      };
      // Simulate a lost acceptance receipt, not an accepted long-running Run.
    },
    async (h, requests) => {
      const s = await h.createConversation();
      assert.equal((await h.run(s.id, 'once')).status, 'unknown');
      deliver('different-session');
      await new Promise((r) => setTimeout(r, 10));
      assert.equal((await h.reconcileRun(s.id)).status, 'unknown');
      deliver();
      let result;
      for (let n = 0; n < 20; n++) {
        await new Promise((r) => setTimeout(r, 10));
        result = await h.reconcileRun(s.id);
        if (result.status !== 'unknown') break;
      }
      assert.equal(result.text, 'late result');
      assert.equal(h.getSession(s.id).outcomeUnknown, false);
      assert.equal(requests.filter((r) => r.method === 'chat.send').length, 1);
    },
  );
});

test('OpenClaw resolves only the requested session, during resume', async () => {
  let session;
  let rejectLookup = true;
  await gateway(
    (request, reply, send) => {
      const { method, params } = request;
      if (method === 'sessions.create') {
        assert.equal(params.agentId, 'work');
        session = { key: params.key, label: params.label, sessionId: 'work-session' };
        return reply(session);
      }
      if (method === 'sessions.resolve') {
        assert.deepEqual(params, { sessionId: session.sessionId, agentId: 'work' });
        if (rejectLookup)
          return send({
            type: 'res',
            id: request.id,
            ok: false,
            error: { code: 'INVALID_REQUEST', message: 'Resolver declined this request' },
          });
        return reply({ key: session.key });
      }
      assert.equal(method, 'sessions.list');
      assert.equal(params.agentId, 'work');
      assert.equal(params.search, session.key);
      reply({ sessions: [session] });
    },
    async (h, requests) => {
      await h.describeActions();
      const receipt = await h.createConversation();
      await h.closeSession(receipt.id);
      assert.deepEqual(
        requests.map((r) => r.method),
        ['connect', 'sessions.create'],
      );

      await assert.rejects(h.resumeSession(receipt), /Resolver declined this request/);
      assert.equal(h.getSession(receipt.id).closed, true);
      rejectLookup = false;
      const resumed = await h.resumeSession(receipt);
      assert.equal(resumed.nativeId, receipt.nativeId);
      assert.deepEqual(
        requests.slice(2).map((r) => r.method),
        ['sessions.resolve', 'sessions.resolve', 'sessions.list'],
      );
    },
    { features: { methods: ['sessions.create', 'sessions.list'], events: [] } },
  );
});

test('OpenClaw requires read access and session listing to offer resume', async () => {
  for (const [scopes, methods] of [
    [['operator.write'], ['sessions.list']],
    [['operator.read'], []],
  ]) {
    await gateway(
      (request) => assert.fail('Unexpected RPC: ' + request.method),
      async (h) => assert.equal((await h.describe()).capabilities.resume, false),
      { auth: { scopes }, features: { methods, events: [] } },
    );
  }
});
