import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import test from 'node:test';
import { PrivateTempDirectoryError } from '@hi-harness/fs';
import { ApiErrorFilter, publicError } from '../dist/http.js';
import { createApplicationHandler } from '../dist/routes.js';

function createMockResponse() {
  let statusCode = 0;
  let body = '';
  return {
    headersSent: false,
    writeHead(status) {
      statusCode = status;
      this.headersSent = true;
    },
    end(chunk = '') {
      body += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
    },
    get statusCode() {
      return statusCode;
    },
    json() {
      return JSON.parse(body);
    },
  };
}

test('gateway http maps PrivateTempDirectoryError to retryable 503 unavailable without leaking cause', () => {
  const error = new PrivateTempDirectoryError(
    new Error('ENOENT: no such file or directory /private/tmp/secret-user-dir'),
  );
  assert.deepEqual(publicError(error, 'req-1'), {
    code: 'unavailable',
    message: 'temp_dir_unavailable',
    requestId: 'req-1',
    retryable: true,
  });

  const request = { requestId: 'req-2' };
  const response = createMockResponse();
  const filter = new ApiErrorFilter({});
  filter.catch(error, {
    switchToHttp: () => ({
      getRequest: () => request,
      getResponse: () => response,
    }),
  });

  assert.equal(response.statusCode, 503);
  assert.deepEqual(response.json(), {
    error: {
      code: 'unavailable',
      message: 'temp_dir_unavailable',
      requestId: 'req-2',
      retryable: true,
    },
  });
});

test('gateway application routes map PrivateTempDirectoryError to 503 temp_dir_unavailable', async () => {
  const token = 'a'.repeat(32);
  const handler = createApplicationHandler({
    token,
    context: {
      principalId: 'principal-1',
      scope: { tenantId: 'tenant-1', accountId: 'account-1', agentId: 'agent-1' },
    },
    harnessInstallations: {
      async status() {
        throw new PrivateTempDirectoryError(new Error('ENOENT'));
      },
      async canManage() {
        return true;
      },
    },
  });

  const request = Readable.from([]);
  request.method = 'GET';
  request.url = '/v1/harness-installations';
  request.headers = {
    authorization: `Bearer ${token}`,
    host: '127.0.0.1',
  };
  const response = createMockResponse();

  await handler(request, response);
  assert.equal(response.statusCode, 503);
  assert.deepEqual(response.json(), { error: 'temp_dir_unavailable' });
  assert.equal(request.httpErrorCode, 'temp_dir_unavailable');
});
