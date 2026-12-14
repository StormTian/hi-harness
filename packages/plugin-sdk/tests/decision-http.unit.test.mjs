import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';
import { DecisionProviderError } from '@hi-harness/contracts';
import { createDecisionHttpClient } from '@hi-harness/plugin-sdk';

async function startServer(t, handler) {
  const sockets = new Set();
  const server = createServer(handler);
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => server.close(() => resolve()));
  });
  const address = server.address();
  return `http://127.0.0.1:${address.port}`;
}

test('createDecisionHttpClient times out when 200 response stalls after headers', async (t) => {
  const endpoint = await startServer(t, (_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.flushHeaders();
    res.write('{"partial":');
    // Intentionally leave the body open to simulate a stalled stream after headers.
  });
  const request = createDecisionHttpClient({ endpoint, timeoutMs: 120 }, {});
  const started = Date.now();
  await assert.rejects(
    request({ hello: 'world' }),
    (error) => error instanceof DecisionProviderError && error.reason === 'timeout',
  );
  assert.ok(Date.now() - started < 1500, 'expected stalled body read to abort promptly');
});

test('createDecisionHttpClient times out when 400 error body stalls after headers', async (t) => {
  const endpoint = await startServer(t, (_req, res) => {
    res.writeHead(400, { 'Content-Type': 'application/json' });
    res.flushHeaders();
    res.write('{"error":');
  });
  const request = createDecisionHttpClient({ endpoint, timeoutMs: 120 }, {});
  const started = Date.now();
  await assert.rejects(
    request({ hello: 'world' }),
    (error) => error instanceof DecisionProviderError && error.reason === 'timeout',
  );
  assert.ok(Date.now() - started < 1500, 'expected stalled 400 body read to abort promptly');
});

test('createDecisionHttpClient parses multi-chunk UTF-8 JSON responses cleanly', async (t) => {
  const payload = Buffer.from(JSON.stringify({ ok: true, label: '你好世界-🚀' }), 'utf8');
  const split = Math.floor(payload.length / 2);
  const endpoint = await startServer(t, (_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.write(payload.subarray(0, split));
    setTimeout(() => res.end(payload.subarray(split)), 15);
  });
  const request = createDecisionHttpClient({ endpoint, timeoutMs: 2000 }, {});
  const result = await request({ hello: 'world' });
  assert.deepEqual(result, { ok: true, label: '你好世界-🚀' });
});
