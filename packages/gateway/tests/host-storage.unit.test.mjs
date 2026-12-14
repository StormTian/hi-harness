import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { Readable } from 'node:stream';
import { describe, it } from 'node:test';
import { ApplicationError } from '@hi-harness/contracts';
import { createHostStorageHandler, hostStoragePath, startGateway } from '../dist/index.js';

function createMockRequest({
  method = 'POST',
  url = hostStoragePath,
  headers = {},
  remoteAddress = '127.0.0.1',
  body = '',
} = {}) {
  const payload = typeof body === 'string' ? Buffer.from(body, 'utf8') : body;
  const stream = Readable.from(payload.length > 0 ? [payload] : []);
  stream.method = method;
  stream.url = url;
  stream.headers = Object.fromEntries(
    Object.entries(headers).map(([key, value]) => [key.toLowerCase(), value]),
  );
  stream.socket = { remoteAddress };
  return stream;
}

function createMockResponse() {
  const headers = new Map();
  let statusCode = 0;
  let body = '';
  return {
    headersSent: false,
    destroyed: false,
    setHeader(name, value) {
      headers.set(name.toLowerCase(), value);
    },
    writeHead(status, extraHeaders = {}) {
      statusCode = status;
      this.headersSent = true;
      for (const [key, value] of Object.entries(extraHeaders)) {
        headers.set(key.toLowerCase(), value);
      }
    },
    end(chunk = '') {
      body += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
    },
    result() {
      return {
        status: statusCode,
        headers,
        json: body ? JSON.parse(body) : null,
      };
    },
  };
}

function makeSnapshot(overrides = {}) {
  return {
    configRevision: 3,
    primaryStorageId: 'inst-primary',
    formats: [{ format: 'sqlite', formatVersion: 2, displayName: 'SQLite v2' }],
    instances: [
      {
        id: 'inst-primary',
        format: 'sqlite',
        formatVersion: 2,
        state: 'active',
        isPrimary: true,
        isRemote: false,
        actions: [],
        updatedAt: '2026-12-05T10:00:00.000Z',
      },
    ],
    ...overrides,
  };
}

describe('Task E7: Gateway host storage control plane endpoint', () => {
  it('rejects invalid capability tokens when constructing handler', () => {
    const controller = { execute: async () => ({ snapshot: makeSnapshot() }) };
    assert.throws(() => createHostStorageHandler({ token: 'short', controller }), /token/i);
    assert.throws(() => createHostStorageHandler({ token: 'Z'.repeat(64), controller }), /token/i);
  });

  it('enforces loopback remoteAddress, rejects Origin header, and checks Bearer token', async () => {
    const token = randomBytes(32).toString('hex');
    let called = 0;
    const handler = createHostStorageHandler({
      token,
      controller: {
        async execute() {
          called += 1;
          return { snapshot: makeSnapshot() };
        },
      },
    });

    // Non-loopback remoteAddress -> 404
    {
      const req = createMockRequest({
        remoteAddress: '192.168.1.42',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ action: 'list' }),
      });
      const res = createMockResponse();
      await handler(req, res);
      assert.equal(res.result().status, 404);
      assert.deepEqual(res.result().json, { error: 'not_found' });
    }

    // Origin header present (CSRF attempt) -> 404
    {
      const req = createMockRequest({
        remoteAddress: '127.0.0.1',
        headers: {
          origin: 'http://localhost:3000',
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ action: 'list' }),
      });
      const res = createMockResponse();
      await handler(req, res);
      assert.equal(res.result().status, 404);
      assert.deepEqual(res.result().json, { error: 'not_found' });
    }

    // Missing Authorization header -> 404
    {
      const req = createMockRequest({
        remoteAddress: '::1',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'list' }),
      });
      const res = createMockResponse();
      await handler(req, res);
      assert.equal(res.result().status, 404);
    }

    // Wrong Bearer token -> 404
    {
      const req = createMockRequest({
        remoteAddress: '::ffff:127.0.0.1',
        headers: {
          authorization: `Bearer ${'0'.repeat(64)}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ action: 'list' }),
      });
      const res = createMockResponse();
      await handler(req, res);
      assert.equal(res.result().status, 404);
    }

    // Non-POST method -> 404
    {
      const req = createMockRequest({
        method: 'GET',
        remoteAddress: '127.0.0.1',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
        },
      });
      const res = createMockResponse();
      await handler(req, res);
      assert.equal(res.result().status, 404);
    }

    assert.equal(called, 0);
  });

  it('handles valid list and requestPrimary commands, invalid JSON/schema (400), CAS conflict (409), and oversized body (413)', async () => {
    const token = randomBytes(32).toString('hex');
    const seen = [];
    const handler = createHostStorageHandler({
      token,
      controller: {
        async execute(command) {
          seen.push(command);
          if (command.action === 'list') {
            return { snapshot: makeSnapshot() };
          }
          if (command.action === 'requestPrimary') {
            if (command.expectedRevision !== 3) {
              throw new ApplicationError('conflict', 'stale revision');
            }
            return {
              snapshot: makeSnapshot({
                configRevision: 4,
                pendingPrimaryStorageId: command.targetId,
              }),
              restartRequired: true,
              storageStartupOperationId: command.operationId,
            };
          }
          throw new ApplicationError('not_found', 'unknown');
        },
      },
    });

    // Valid list (IPv6 loopback) -> 200
    {
      const req = createMockRequest({
        remoteAddress: '::1',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json; charset=utf-8',
        },
        body: JSON.stringify({ action: 'list' }),
      });
      const res = createMockResponse();
      await handler(req, res);
      assert.equal(res.result().status, 200);
      assert.equal(res.result().json.snapshot.primaryStorageId, 'inst-primary');
    }

    // Valid requestPrimary -> 200
    {
      const req = createMockRequest({
        remoteAddress: '127.0.0.1',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          action: 'requestPrimary',
          operationId: 'op-primary-1',
          expectedRevision: 3,
          targetId: 'inst-peer',
        }),
      });
      const res = createMockResponse();
      await handler(req, res);
      assert.equal(res.result().status, 200);
      assert.equal(res.result().json.restartRequired, true);
      assert.equal(res.result().json.storageStartupOperationId, 'op-primary-1');
    }

    // CAS conflict -> 409
    {
      const req = createMockRequest({
        remoteAddress: '127.0.0.1',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          action: 'requestPrimary',
          operationId: 'op-primary-stale',
          expectedRevision: 1,
          targetId: 'inst-peer',
        }),
      });
      const res = createMockResponse();
      await handler(req, res);
      assert.equal(res.result().status, 409);
      assert.deepEqual(res.result().json, { error: 'conflict' });
    }

    // Invalid JSON -> 400
    {
      const req = createMockRequest({
        remoteAddress: '127.0.0.1',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
        },
        body: '{not-json',
      });
      const res = createMockResponse();
      await handler(req, res);
      assert.equal(res.result().status, 400);
      assert.deepEqual(res.result().json, { error: 'invalid_request' });
    }

    // Invalid schema (unknown action / missing fields) -> 400
    {
      const req = createMockRequest({
        remoteAddress: '127.0.0.1',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ action: 'create', operationId: 'op-1' }),
      });
      const res = createMockResponse();
      await handler(req, res);
      assert.equal(res.result().status, 400);
      assert.deepEqual(res.result().json, { error: 'invalid_request' });
    }

    // Wrong Content-Type -> 400
    {
      const req = createMockRequest({
        remoteAddress: '127.0.0.1',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'text/plain',
        },
        body: JSON.stringify({ action: 'list' }),
      });
      const res = createMockResponse();
      await handler(req, res);
      assert.equal(res.result().status, 400);
      assert.deepEqual(res.result().json, { error: 'invalid_request' });
    }

    // Oversized body (> 64 KiB) -> 413 + Connection: close
    {
      const oversized = JSON.stringify({
        action: 'create',
        operationId: 'op-big',
        expectedRevision: 3,
        format: { format: 'sqlite', formatVersion: 2 },
        config: { padding: 'x'.repeat(70 * 1024) },
      });
      const req = createMockRequest({
        remoteAddress: '127.0.0.1',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
        },
        body: oversized,
      });
      const res = createMockResponse();
      await handler(req, res);
      assert.equal(res.result().status, 413);
      assert.equal(res.result().headers.get('connection'), 'close');
      assert.deepEqual(res.result().json, { error: 'too_large' });
    }

    assert.equal(seen.length, 3);
  });

  it('wires optional hostStorage cleanly into startGateway over loopback HTTP', async () => {
    const token = randomBytes(32).toString('hex');
    const gateway = await startGateway(
      { host: '127.0.0.1', port: 0 },
      {
        token: 'a'.repeat(32),
        hostStorage: {
          token,
          controller: {
            async execute(command) {
              assert.equal(command.action, 'list');
              return { snapshot: makeSnapshot() };
            },
          },
        },
      },
    );
    try {
      // Request with Origin header is rejected with 404 even with valid token.
      const withOrigin = await fetch(`${gateway.url}${hostStoragePath}`, {
        method: 'POST',
        headers: {
          Origin: 'http://evil.example',
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ action: 'list' }),
      });
      assert.equal(withOrigin.status, 404);

      // Valid loopback request succeeds with 200.
      const valid = await fetch(`${gateway.url}${hostStoragePath}`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ action: 'list' }),
      });
      assert.equal(valid.status, 200);
      const payload = await valid.json();
      assert.equal(payload.snapshot.primaryStorageId, 'inst-primary');
    } finally {
      await gateway.close();
    }
  });
});
