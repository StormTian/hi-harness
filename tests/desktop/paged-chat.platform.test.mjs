import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { accountPipe } from '../../apps/desktop/native-windows/account-pipe.mjs';
import { createChatClient } from '../../packages/client-sdk/dist/index.js';

// Exercise both native boundaries with the exact request targets emitted by the client.
async function pages({ pagedOnly = false } = {}) {
  const client = createChatClient({
    request(path, method) {
      assert.equal(method, 'GET');
      return path;
    },
  });
  const page = (cursor = {}) => client.get('side-1', 200, { paged: true, ...cursor });
  const first = await page();
  const valid = [
    first,
    await page({ beforeSeq: 201 }),
    await page({ beforeSeq: 1 }),
    await page({ beforeMessageId: 'native:1/图 ?&=' }),
    await page({ nativeCursor: 'cursor+/= %' }),
    await page({ beforeSeq: Number.MAX_SAFE_INTEGER }),
  ];
  const invalid = [
    await page({ beforeSeq: Number.MAX_SAFE_INTEGER + 1 }),
    await page({ beforeSeq: 0 }),
    await page({ beforeSeq: 1.5 }),
    await page({ beforeSeq: 1, beforeMessageId: 'other' }),
    await page({ beforeSeq: 1, nativeCursor: 'other' }),
    await page({ beforeMessageId: 'other', nativeCursor: 'other' }),
    await page({ beforeMessageId: 'x'.repeat(1025) }),
    await page({ nativeCursor: 'x'.repeat(4097) }),
    first + '&paged=1',
    first + '&extra=1',
    first + '&limit=200',
    first + '&nativeCursor=',
    first + '&nativeCursor=%ZZ',
    first + '&nativeCursor=x&nativeCursor=y',
    first.replace('200', '201'),
    first.replace('side-1', 'side-1/messages'),
  ];
  return [
    // Ordinary reads use the existing bridge route, outside the Swift pagination helper.
    ['GET', await client.get('side-1'), !pagedOnly],
    ['GET', await client.get('side-1', 200), !pagedOnly],
    ...valid.map((path) => ['GET', path, true]),
    ...valid.map((path) => ['POST', path, false]),
    ...invalid.map((path) => ['GET', path, false]),
  ];
}

test('Windows account pipe forwards only authorized SDK chat pages to the upstream', async (t) => {
  const calls = [];
  const upstream = createServer((req, res) => {
    calls.push([
      req.method,
      req.url,
      req.headers.authorization,
      req.headers['x-hh-host-credential'],
    ]);
    res.writeHead(200, { 'content-type': 'application/json' }).end('{}');
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  t.after(() => upstream.close());
  const key = randomBytes(32).toString('hex');
  const pipe = accountPipe(
    { url: 'http://127.0.0.1:' + upstream.address().port, token: 'fixture' },
    'workspace',
    key,
  );
  t.after(() => pipe.close());
  pipe.httpServer.listen(0, '127.0.0.1');
  await once(pipe.httpServer, 'listening');
  const headers = {
    host: 'hh-desktop.invalid',
    'x-hh-host': key,
    'content-type': 'application/json',
  };
  async function send(method, path, extra = {}) {
    const req = request({
      host: '127.0.0.1',
      port: pipe.httpServer.address().port,
      method,
      path,
      headers: { ...headers, ...extra },
    });
    req.end(method === 'POST' ? '{}' : undefined);
    const [res] = await once(req, 'response');
    let body = '';
    for await (const chunk of res) body += chunk;
    return { status: res.statusCode, body };
  }
  headers['x-hh-identity'] = JSON.parse((await send('GET', '/hh-account/session')).body).revision;
  calls.length = 0;
  const cases = await pages();
  const statuses = [];
  for (const [method, path] of cases) statuses.push((await send(method, '/hh-api' + path)).status);
  assert.deepEqual(
    statuses,
    cases.map(([, , valid]) => (valid ? 200 : 403)),
  );
  const first = '/hh-api' + cases.find(([, path]) => path.includes('paged=1'))[1];
  assert.equal((await send('GET', first, { 'x-hh-host': 'wrong' })).status, 403);
  assert.equal((await send('GET', first, { origin: 'https://example.org' })).status, 403);
  assert.equal((await send('GET', first, { 'x-hh-identity': 'stale' })).status, 409);
  assert.deepEqual(
    calls,
    cases
      .filter(([, , valid]) => valid)
      .map(([, path]) => ['GET', path, 'Bearer fixture', undefined]),
  );
});

test(
  'macOS accepts the same SDK chat pages and rejects the same invalid targets',
  { skip: process.platform !== 'darwin' },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'hh-paged-chat-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const main = join(dir, 'main.swift');
    const binary = join(dir, 'check');
    await writeFile(
      main,
      `while let line = readLine() {
    let pair = line.split(separator: " ", maxSplits: 1)
    print(DesktopLocation.allowsPagedChat(verb: String(pair[0]), path: String(pair[1])))
}
`,
    );
    execFileSync('xcrun', [
      'swiftc',
      'apps/desktop/native/DesktopLocation.swift',
      main,
      '-o',
      binary,
    ]);
    const cases = await pages({ pagedOnly: true });
    const input = cases.map(([method, path]) => method + ' ' + path).join('\n');
    const result = execFileSync(binary, { input, encoding: 'utf8' });
    assert.deepEqual(
      result.trim().split('\n'),
      cases.map(([, , valid]) => String(valid)),
    );
  },
);
