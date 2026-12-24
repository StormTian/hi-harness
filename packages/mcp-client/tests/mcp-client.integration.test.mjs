import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import { ChannelError } from '@hi-harness/contracts';
import {
  classifyMcpTool,
  createMcpClient,
  createMcpOAuthProvider,
  createMcpToolCatalog,
  discoverMcpOAuthEndpoints,
  mapHttpStatusToChannelError,
  sanitizeToolMessage,
} from '../dist/index.js';

const MOCK_STDIO_SCRIPT = fileURLToPath(new URL('./fixtures/mock-stdio-mcp.mjs', import.meta.url));
const PING_COLLISION_SCRIPT = fileURLToPath(
  new URL('./fixtures/mock-stdio-ping-collision.mjs', import.meta.url),
);

async function startHttpServer(handler) {
  const server = createServer(handler);
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  return {
    url: `http://127.0.0.1:${address.port}`,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

async function readJsonBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

describe('@hi-harness/mcp-client', () => {
  it('connects over Streamable HTTP with JSON + SSE responses, session tracking, and tool discovery', async () => {
    let deletedSession = null;
    let listCalls = 0;
    let toolsVersion = 1;
    let lastAuthHeader = null;

    const srv = await startHttpServer(async (req, res) => {
      lastAuthHeader = req.headers.authorization ?? null;
      if (req.method === 'DELETE') {
        deletedSession = req.headers['mcp-session-id'] ?? null;
        res.writeHead(204).end();
        return;
      }
      if (req.method !== 'POST' || req.url !== '/mcp') {
        res.writeHead(404).end();
        return;
      }
      if (req.headers.authorization !== 'Bearer secret-token-1') {
        res.writeHead(401).end();
        return;
      }
      const msg = await readJsonBody(req);
      if (msg.method === 'initialize') {
        res.writeHead(200, {
          'content-type': 'application/json',
          'mcp-session-id': 'sess-42',
        });
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              protocolVersion: '2025-03-26',
              capabilities: { tools: { listChanged: true } },
              serverInfo: { name: 'streamable-fixture', version: '1.2.3' },
            },
          }),
        );
        return;
      }
      if (msg.method === 'notifications/initialized') {
        assert.equal(req.headers['mcp-session-id'], 'sess-42');
        res.writeHead(202).end();
        return;
      }
      if (msg.method === 'tools/list') {
        listCalls++;
        const tools =
          toolsVersion === 1
            ? [
                {
                  name: 'search_issues',
                  description: 'Search project issues by keyword.',
                  inputSchema: {
                    type: 'object',
                    properties: { query: { type: 'string' } },
                    required: ['query'],
                  },
                  annotations: { readOnlyHint: true },
                },
                {
                  name: 'transition_issue',
                  description: 'Move an issue to another workflow node.',
                  inputSchema: {
                    type: 'object',
                    properties: { issueId: { type: 'string' }, node: { type: 'string' } },
                    required: ['issueId', 'node'],
                  },
                },
              ]
            : [
                {
                  name: 'search_issues',
                  description: 'Search project issues by keyword (v2).',
                  inputSchema: { type: 'object', properties: { query: { type: 'string' } } },
                  annotations: { readOnlyHint: true },
                },
              ];
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools } }));
        return;
      }
      if (msg.method === 'tools/call') {
        // Respond via SSE stream with a list_changed notification followed by the tool result.
        toolsVersion = 2;
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(
          `event: message\ndata: ${JSON.stringify({
            jsonrpc: '2.0',
            method: 'notifications/tools/list_changed',
          })}\n\n`,
        );
        res.write(
          `event: message\ndata: ${JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              content: [
                {
                  type: 'text',
                  text: JSON.stringify({ matched: [msg.params.arguments.query] }),
                },
              ],
            },
          })}\n\n`,
        );
        res.end();
        return;
      }
      res.writeHead(400).end();
    });

    let allowWrites = false;
    let toolsChangedCount = 0;
    let catalog;
    const client = createMcpClient({
      transport: { type: 'streamable-http', url: `${srv.url}/mcp` },
      resolveHeaders: async () => ({ Authorization: 'Bearer secret-token-1' }),
      onToolsChanged: () => {
        toolsChangedCount++;
        catalog?.invalidate();
      },
    });
    catalog = createMcpToolCatalog(client, {
      isToolAllowed: (_tool, access) => access === 'read' || allowWrites,
    });

    try {
      const info = await client.connect();
      assert.equal(info.serverName, 'streamable-fixture');
      assert.equal(lastAuthHeader, 'Bearer secret-token-1');

      // Only read tools are visible while allowWrites is false.
      const discovered = await catalog.discover({ kind: 'tools', query: 'issues' });
      assert.equal(discovered.items.length, 1);
      assert.equal(discovered.items[0].id, 'search_issues');

      // Write tool execution is blocked with insufficient_scope.
      await assert.rejects(
        () => catalog.execute('transition_issue', { issueId: '1', node: 'done' }),
        (error) => error instanceof ChannelError && error.code === 'insufficient_scope',
      );

      // Missing required parameter fails with invalid_input before hitting the network.
      await assert.rejects(
        () => catalog.execute('search_issues', {}),
        (error) => error instanceof ChannelError && error.code === 'invalid_input',
      );

      // Valid read call succeeds and receives SSE list_changed notification.
      const result = await catalog.execute('search_issues', { query: 'payment' });
      assert.deepEqual(result, { matched: ['payment'] });
      assert.equal(toolsChangedCount, 1);

      // Next discovery refreshes from server because cache was invalidated.
      const refreshed = await catalog.discover({ kind: 'tools', id: 'search_issues' });
      assert.match(refreshed.items[0].description, /\(v2\)/);
      assert.equal(listCalls, 2);

      // Enabling writes unlocks transition_issue in discovery.
      allowWrites = true;
      const withWrites = await catalog.discover({ kind: 'tools' });
      assert.equal(withWrites.items.length, 1);
    } finally {
      await client.close();
      await srv.close();
    }
    assert.equal(deletedSession, 'sess-42');
  });

  it('falls back to Legacy HTTP+SSE when Streamable HTTP returns HTTP 405', async () => {
    let sseRes = null;
    const srv = await startHttpServer(async (req, res) => {
      if (req.method === 'POST' && req.url === '/sse') {
        res.writeHead(405).end();
        return;
      }
      if (req.method === 'GET' && req.url === '/sse') {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write('event: endpoint\ndata: /messages?session=abc\n\n');
        sseRes = res;
        req.on('close', () => {
          sseRes = null;
        });
        return;
      }
      if (req.method === 'POST' && req.url === '/messages?session=abc') {
        const msg = await readJsonBody(req);
        if (msg.method === 'ping') return;
        res.writeHead(202).end();
        if (!sseRes || msg.id === undefined) return;
        if (msg.method === 'initialize') {
          sseRes.write(
            `event: message\ndata: ${JSON.stringify({
              jsonrpc: '2.0',
              id: msg.id,
              result: {
                protocolVersion: '2024-11-05',
                capabilities: { tools: {} },
                serverInfo: { name: 'legacy-sse-fixture' },
              },
            })}\n\n`,
          );
        } else if (msg.method === 'tools/list') {
          sseRes.write(
            `event: message\ndata: ${JSON.stringify({
              jsonrpc: '2.0',
              id: msg.id,
              result: {
                tools: [{ name: 'get_space', description: 'Get space details' }],
              },
            })}\n\n`,
          );
        }
        return;
      }
      res.writeHead(404).end();
    });

    let disconnected;
    const ended = new Promise((resolve) => {
      disconnected = resolve;
    });
    const client = createMcpClient({
      requestTimeoutMs: 450,
      onDisconnect: disconnected,
      transport: { type: 'streamable-http', url: `${srv.url}/sse` },
    });
    try {
      const info = await client.connect();
      assert.equal(info.serverName, 'legacy-sse-fixture');
      const tools = await client.listTools();
      assert.deepEqual(
        tools.map((t) => t.name),
        ['get_space'],
      );
      await new Promise((resolve) => setTimeout(resolve, 550));
      assert.equal((await client.listTools())[0].name, 'get_space');
      await assert.rejects(() => client.ping(AbortSignal.timeout(50)), { code: 'unavailable' });
      sseRes.end();
      await Promise.race([ended, new Promise((_, reject) => setTimeout(reject, 1000).unref())]);
      assert.equal(client.isConnected(), false);
    } finally {
      await client.close();
      await srv.close();
    }
  });

  it('connects to local Stdio MCP server with isolated env and maps crashed writes to unknown_outcome', async () => {
    process.env.HH_UNRELATED_HOST_SECRET = 'do-not-leak';
    const client = createMcpClient({
      transport: {
        type: 'stdio',
        command: process.execPath,
        args: [MOCK_STDIO_SCRIPT],
        env: { MCP_PUBLIC_FLAG: 'yes' },
      },
      resolveEnv: async () => ({ MCP_SECRET_TOKEN: 'injected-secret' }),
    });
    const catalog = createMcpToolCatalog(client);

    try {
      const info = await client.connect();
      assert.equal(info.serverName, 'mock-stdio-mcp');
      await client.ping();

      const envResult = await catalog.execute('read_env_probe', {});
      assert.deepEqual(envResult, {
        secretToken: 'injected-secret',
        publicFlag: 'yes',
        leakedHostVar: null,
      });

      const listResult = await catalog.execute('list_work_items', { projectKey: 'demo' });
      assert.deepEqual(listResult, {
        projectKey: 'demo',
        items: [{ id: 'wi-1', title: 'Implement MCP client' }],
      });

      const writeResult = await catalog.execute('update_work_item', {
        workItemId: 'wi-1',
        status: 'in_progress',
      });
      assert.deepEqual(writeResult, { updated: true, workItemId: 'wi-1' });

      // Crashing during a write operation must report unknown_outcome so callers do not retry blindly.
      await assert.rejects(
        () => catalog.execute('update_work_item', { workItemId: 'crash' }),
        (error) => error instanceof ChannelError && error.code === 'unknown_outcome',
      );
    } finally {
      delete process.env.HH_UNRELATED_HOST_SECRET;
      await client.close();
    }
  });

  it('classifies tools conservatively and redacts secret patterns from error messages', () => {
    assert.equal(classifyMcpTool({ name: 'get_work_item' }), 'read');
    for (const name of ['update_work_item', 'getAndDeleteItem', 'get.remove', 'list-create']) {
      assert.equal(classifyMcpTool({ name, annotations: { readOnlyHint: true } }), 'write');
    }
    assert.equal(classifyMcpTool({ name: 'search_views' }), 'read');
    assert.equal(classifyMcpTool({ name: 'update_work_item' }), 'write');
    assert.equal(classifyMcpTool({ name: 'mysterious_action' }), 'write');
    assert.equal(
      classifyMcpTool({ name: 'mysterious_action', annotations: { readOnlyHint: true } }),
      'write',
    );
    assert.equal(
      classifyMcpTool(
        { name: 'get_work_item', annotations: { readOnlyHint: true } },
        { forceWrite: ['get_work_item'] },
      ),
      'write',
    );
    assert.equal(
      sanitizeToolMessage('Auth failed: bearer=abc123 token:xyz\nretry'),
      'Auth failed: bearer=[redacted] token=[redacted] retry',
    );
  });

  it('discovers OAuth endpoints and exchanges/refreshes PKCE tokens', async () => {
    const srv = await startHttpServer(async (req, res) => {
      if (req.url === '/.well-known/oauth-protected-resource') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ authorization_servers: [`${srv.url}`] }));
        return;
      }
      if (req.url === '/.well-known/oauth-authorization-server') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            issuer: srv.url,
            authorization_endpoint: `${srv.url}/oauth/authorize`,
            token_endpoint: `${srv.url}/oauth/token`,
          }),
        );
        return;
      }
      if (req.method === 'POST' && req.url === '/oauth/token') {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const body = new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
        const grantType = body.get('grant_type');
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            access_token: grantType === 'refresh_token' ? 'refreshed-tok' : 'initial-tok',
            refresh_token: 'refresh-tok-1',
            expires_in: 3600,
            scope: 'project:read project:write',
          }),
        );
        return;
      }
      res.writeHead(404).end();
    });

    try {
      const endpoints = await discoverMcpOAuthEndpoints(
        `${srv.url}/mcp`,
        AbortSignal.timeout(5_000),
      );
      assert.equal(endpoints.authorizeUrl, `${srv.url}/oauth/authorize`);
      assert.equal(endpoints.tokenUrl, `${srv.url}/oauth/token`);

      const provider = createMcpOAuthProvider({
        id: 'mcp-test',
        clientId: 'client-123',
        authorizeUrl: endpoints.authorizeUrl,
        tokenUrl: endpoints.tokenUrl,
        scopes: ['project:read'],
      });
      const authUrl = new URL(
        provider.authorizationUrl({
          state: 'st-1',
          codeChallenge: 'ch-1',
          redirectUri: 'http://127.0.0.1:9999/oauth/callback',
        }),
      );
      assert.equal(authUrl.searchParams.get('client_id'), 'client-123');
      assert.equal(authUrl.searchParams.get('code_challenge_method'), 'S256');

      const exchanged = await provider.exchange({
        code: 'code-1',
        codeVerifier: 'ver-1',
        redirectUri: 'http://127.0.0.1:9999/oauth/callback',
        signal: AbortSignal.timeout(5_000),
      });
      assert.equal(exchanged.accessToken, 'initial-tok');
      assert.deepEqual(exchanged.scopes, ['project:read', 'project:write']);

      const refreshed = await provider.refresh('refresh-tok-1', AbortSignal.timeout(5_000));
      assert.equal(refreshed.accessToken, 'refreshed-tok');
    } finally {
      await srv.close();
    }
  });
});

it('reinitializes an expired session once for concurrent reads and never retries a write', async () => {
  let starts = 0;
  const calls = [];
  const client = createMcpClient({
    transport: { type: 'streamable-http', url: 'https://example.invalid/mcp' },
    async fetch(_url, options) {
      if (options.method === 'DELETE') return new Response(null, { status: 204 });
      const msg = JSON.parse(options.body);
      const session = options.headers['Mcp-Session-Id'];
      calls.push([msg.method, session]);
      if (msg.method === 'initialize') {
        assert.equal(session, undefined);
        return Response.json(
          { id: msg.id, result: { protocolVersion: '2025-03-26' } },
          { headers: { 'mcp-session-id': 'session-' + ++starts } },
        );
      }
      if (msg.method === 'notifications/initialized') return new Response(null, { status: 202 });
      if (session === 'session-1' || msg.method === 'tools/call')
        return new Response(null, { status: 404 });
      return Response.json({ id: msg.id, result: { tools: [] } });
    },
  });
  try {
    await client.connect();
    await Promise.all([client.listTools(), client.listTools()]);
    assert.equal(starts, 2);
    await assert.rejects(() => client.callTool('update_work_item', {}, { writeOperation: true }), {
      code: 'unknown_outcome',
    });
    assert.equal(calls.filter(([method]) => method === 'tools/call').length, 1);
    assert.equal(starts, 3);
    await client.listTools();
    assert.deepEqual(calls.at(-1), ['tools/list', 'session-3']);
  } finally {
    await client.close();
  }
});

it('rejects mismatched responses and incomplete or ambiguous tool catalogs', async () => {
  let page;
  const client = createMcpClient({
    transport: { type: 'streamable-http', url: 'https://example.invalid/mcp' },
    fetch: async (_url, request) => {
      const { method, id } = JSON.parse(request.body);
      if (method === 'notifications/initialized') return new Response(null, { status: 202 });
      if (method === 'initialize')
        return Response.json({ jsonrpc: '2.0', id, result: { protocolVersion: '2025-03-26' } });
      if (method === 'tools/call')
        return Response.json({ jsonrpc: '2.0', id: id + 1, result: { content: [] } });
      return Response.json({ jsonrpc: '2.0', id, result: page });
    },
  });
  try {
    await client.connect();
    await assert.rejects(client.callTool('update_item', {}, { writeOperation: true }), {
      code: 'unknown_outcome',
    });
    page = { tools: [], nextCursor: 'loop' };
    await assert.rejects(client.listTools(), { code: 'unavailable' });
    page = { tools: [{ name: 'get_item' }, { name: 'get_item' }] };
    await assert.rejects(client.listTools(), { code: 'unavailable' });
  } finally {
    await client.close();
  }
});

it('rechecks tool access when the server invalidates a pending listing', async () => {
  let calls = 0;
  const catalog = createMcpToolCatalog(
    {
      async listTools() {
        const first = ++calls === 1;
        if (first) {
          await Promise.resolve();
          catalog.invalidate();
        }
        return [{ name: 'get_item', inputSchema: {}, annotations: { readOnlyHint: first } }];
      },
    },
    { isToolAllowed: (_tool, access) => access === 'read' },
  );
  assert.deepEqual(await catalog.discover({ kind: 'tools' }), { items: [] });
  await assert.rejects(catalog.execute('get_item', {}), { code: 'insufficient_scope' });
});

it('lets one caller cancel its own wait without failing the shared listing', async () => {
  // Both orders of the reported case: the settings request (15 s) and a host
  // discovery sharing one cold listing.
  for (const settingsFirst of [true, false]) {
    let calls = 0;
    let release;
    const listing = new Promise((resolve) => {
      release = resolve;
    });
    const catalog = createMcpToolCatalog({
      async listTools(signal) {
        calls++;
        assert.equal(signal, undefined, 'the listing runs on the client lifecycle');
        return listing;
      },
    });
    const settings = new AbortController();
    const discovery = new AbortController();
    const waits = settingsFirst
      ? [catalog.listAll(settings.signal), catalog.listAll(discovery.signal)]
      : [catalog.listAll(discovery.signal), catalog.listAll(settings.signal)];
    const [settingsWait, discoveryWait] = settingsFirst ? waits : [waits[1], waits[0]];

    settings.abort();
    await assert.rejects(settingsWait, (error) => error.name === 'AbortError');

    release([{ name: 'get_item', inputSchema: {} }]);
    assert.deepEqual(
      (await discoveryWait).map((tool) => tool.name),
      ['get_item'],
    );
    assert.equal(calls, 1, 'both callers share one listing');
  }
});

it('rejects a caller that is already aborted and keeps the listing for the next one', async () => {
  let calls = 0;
  let release;
  const listing = new Promise((resolve) => {
    release = resolve;
  });
  const catalog = createMcpToolCatalog({
    async listTools() {
      calls++;
      return listing;
    },
  });

  await assert.rejects(
    catalog.listAll(AbortSignal.abort()),
    (error) => error.name === 'AbortError',
  );
  release([{ name: 'get_item', inputSchema: {} }]);
  assert.deepEqual(
    (await catalog.listAll()).map((tool) => tool.name),
    ['get_item'],
  );
  assert.equal(calls, 1);
});

it('fails every waiter when the shared listing itself fails', async () => {
  const catalog = createMcpToolCatalog({
    async listTools() {
      throw new ChannelError('unavailable');
    },
  });
  const first = new AbortController();
  await assert.rejects(catalog.listAll(first.signal), { code: 'unavailable' });
  await assert.rejects(catalog.listAll(), { code: 'unavailable' });
});

it('keeps the other waiters when an invalidated listing retries after its first caller aborted', async () => {
  let calls = 0;
  let invalidate;
  const gate = new Promise((resolve) => {
    invalidate = resolve;
  });
  let release;
  const retried = new Promise((resolve) => {
    release = resolve;
  });
  const catalog = createMcpToolCatalog({
    async listTools() {
      calls++;
      if (calls === 1) {
        // Let the caller publish the pending listing before invalidating it.
        await gate;
        catalog.invalidate();
        return [{ name: 'stale', inputSchema: {} }];
      }
      return retried;
    },
  });
  const first = new AbortController();
  const other = new AbortController();
  const firstWait = catalog.listAll(first.signal);
  const otherWait = catalog.listAll(other.signal);

  invalidate();
  first.abort();
  await assert.rejects(firstWait, (error) => error.name === 'AbortError');

  release([{ name: 'get_item', inputSchema: {} }]);
  assert.deepEqual(
    (await otherWait).map((tool) => tool.name),
    ['get_item'],
  );
  assert.equal(calls, 2, 'the invalidated listing retried once');
});

it('does not leave a listing nobody waits for as an unhandled rejection', async () => {
  let fail;
  const listing = new Promise((_resolve, reject) => {
    fail = reject;
  });
  const catalog = createMcpToolCatalog({
    async listTools() {
      return listing;
    },
  });

  // The only caller aborts before the listing settles, so nothing else would
  // handle its rejection.
  await assert.rejects(
    catalog.listAll(AbortSignal.abort()),
    (error) => error.name === 'AbortError',
  );
  fail(new ChannelError('unavailable'));
  await new Promise((resolve) => setTimeout(resolve, 20));
});

it('reports unknown_outcome for a dispatched write that fails with HTTP 500 and never resends it', async () => {
  assert.equal(mapHttpStatusToChannelError(500, true).code, 'unknown_outcome');
  assert.equal(mapHttpStatusToChannelError(503, true).code, 'unknown_outcome');
  assert.equal(mapHttpStatusToChannelError(500, false).code, 'unavailable');
  assert.equal(mapHttpStatusToChannelError(429, true).code, 'unavailable');

  const sent = [];
  const client = createMcpClient({
    transport: { type: 'streamable-http', url: 'https://example.invalid/mcp' },
    async fetch(_url, options) {
      const msg = JSON.parse(options.body);
      if (msg.method === 'initialize') {
        return Response.json({
          jsonrpc: '2.0',
          id: msg.id,
          result: { protocolVersion: '2025-03-26' },
        });
      }
      if (msg.method === 'notifications/initialized') return new Response(null, { status: 202 });
      if (msg.method === 'tools/list') {
        return Response.json({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            tools: [
              {
                name: 'update_work_item',
                description: 'Update a work item.',
                inputSchema: { type: 'object', properties: {} },
              },
              {
                name: 'get_work_item',
                description: 'Read a work item.',
                inputSchema: { type: 'object', properties: {} },
                annotations: { readOnlyHint: true },
              },
            ],
          },
        });
      }
      if (msg.method === 'tools/call') {
        // The server commits the mutation and then fails while building the response.
        sent.push(msg.params.name);
        return new Response(null, { status: 500 });
      }
      return new Response(null, { status: 400 });
    },
  });
  const catalog = createMcpToolCatalog(client);

  try {
    await client.connect();
    await assert.rejects(
      () => catalog.execute('update_work_item', { workItemId: 'wi-1' }),
      (error) => error instanceof ChannelError && error.code === 'unknown_outcome',
    );
    assert.deepEqual(sent, ['update_work_item']);

    // A read keeps the retryable mapping.
    await assert.rejects(
      () => catalog.execute('get_work_item', { id: 'wi-1' }),
      (error) => error instanceof ChannelError && error.code === 'unavailable',
    );
    assert.deepEqual(sent, ['update_work_item', 'get_work_item']);
  } finally {
    await client.close();
  }
});

it('keeps path-scoped OAuth issuers and refuses metadata that declares another issuer', async () => {
  const metadata = {
    '/.well-known/oauth-authorization-server/tenant-a': {
      issuer: 'https://as.example.com/tenant-a',
      authorization_endpoint: 'https://as.example.com/tenant-a/authorize',
      token_endpoint: 'https://as.example.com/tenant-a/token',
    },
    '/.well-known/oauth-authorization-server/tenant-b': {
      issuer: 'https://as.example.com/tenant-b',
      authorization_endpoint: 'https://as.example.com/tenant-b/authorize',
      token_endpoint: 'https://as.example.com/tenant-b/token',
    },
  };
  const requested = [];
  const fetchImpl = async (url) => {
    const path = new URL(url).pathname;
    requested.push(path);
    if (path === '/.well-known/oauth-protected-resource') {
      return Response.json({
        authorization_servers: [
          'https://as.example.com/tenant-a',
          'https://as.example.com/tenant-b',
        ],
      });
    }
    const document = metadata[path];
    return document ? Response.json(document) : new Response(null, { status: 404 });
  };

  const endpoints = await discoverMcpOAuthEndpoints(
    'https://mcp.example.com/mcp',
    AbortSignal.timeout(5_000),
    fetchImpl,
  );
  assert.equal(endpoints.authorizeUrl, 'https://as.example.com/tenant-a/authorize');
  assert.equal(endpoints.tokenUrl, 'https://as.example.com/tenant-a/token');
  assert.deepEqual(requested, [
    '/.well-known/oauth-protected-resource',
    '/.well-known/oauth-authorization-server/tenant-a',
  ]);

  // An origin-only issuer keeps the plain well-known path.
  const originRequested = [];
  const originIssuer = async (url) => {
    const path = new URL(url).pathname;
    originRequested.push(path);
    if (path === '/.well-known/oauth-protected-resource') {
      return Response.json({ authorization_servers: ['https://as.example.com'] });
    }
    if (path === '/.well-known/oauth-authorization-server') {
      return Response.json({
        issuer: 'https://as.example.com',
        authorization_endpoint: 'https://as.example.com/authorize',
        token_endpoint: 'https://as.example.com/token',
      });
    }
    return new Response(null, { status: 404 });
  };
  const originEndpoints = await discoverMcpOAuthEndpoints(
    'https://mcp.example.com/mcp',
    AbortSignal.timeout(5_000),
    originIssuer,
  );
  assert.equal(originEndpoints.authorizeUrl, 'https://as.example.com/authorize');
  assert.deepEqual(originRequested, [
    '/.well-known/oauth-protected-resource',
    '/.well-known/oauth-authorization-server',
  ]);

  // The second issuer on the same host is reached through its own path.
  const tenantB = async (url) => {
    const path = new URL(url).pathname;
    if (path === '/.well-known/oauth-protected-resource') {
      return Response.json({ authorization_servers: ['https://as.example.com/tenant-b'] });
    }
    const document = metadata[path];
    return document ? Response.json(document) : new Response(null, { status: 404 });
  };
  const second = await discoverMcpOAuthEndpoints(
    'https://mcp.example.com/mcp',
    AbortSignal.timeout(5_000),
    tenantB,
  );
  assert.equal(second.authorizeUrl, 'https://as.example.com/tenant-b/authorize');

  // A terminating slash on the issuer still addresses the tenant path.
  const trailing = async (url) => {
    const path = new URL(url).pathname;
    if (path === '/.well-known/oauth-protected-resource') {
      return Response.json({ authorization_servers: ['https://as.example.com/tenant-a/'] });
    }
    const document = metadata[path];
    return document ? Response.json(document) : new Response(null, { status: 404 });
  };
  const trailingEndpoints = await discoverMcpOAuthEndpoints(
    'https://mcp.example.com/mcp',
    AbortSignal.timeout(5_000),
    trailing,
  );
  assert.equal(trailingEndpoints.authorizeUrl, 'https://as.example.com/tenant-a/authorize');

  // Tenant metadata served under the requested path must still declare that issuer.
  const mismatched = async (url) => {
    const path = new URL(url).pathname;
    if (path === '/.well-known/oauth-protected-resource') {
      return Response.json({ authorization_servers: ['https://as.example.com/tenant-a'] });
    }
    if (path === '/.well-known/oauth-authorization-server/tenant-a') {
      return Response.json(metadata['/.well-known/oauth-authorization-server/tenant-b']);
    }
    return new Response(null, { status: 404 });
  };
  await assert.rejects(
    () =>
      discoverMcpOAuthEndpoints(
        'https://mcp.example.com/mcp',
        AbortSignal.timeout(5_000),
        mismatched,
      ),
    (error) => error instanceof ChannelError && error.code === 'unavailable',
  );

  // An origin-level document is not a substitute for a path-scoped issuer.
  const originOnly = async (url) => {
    const path = new URL(url).pathname;
    if (path === '/.well-known/oauth-protected-resource') {
      return Response.json({ authorization_servers: ['https://as.example.com/tenant-a'] });
    }
    if (path === '/.well-known/oauth-authorization-server') {
      return Response.json({
        issuer: 'https://as.example.com',
        authorization_endpoint: 'https://as.example.com/authorize',
        token_endpoint: 'https://as.example.com/token',
      });
    }
    return new Response(null, { status: 404 });
  };
  await assert.rejects(
    () =>
      discoverMcpOAuthEndpoints(
        'https://mcp.example.com/mcp',
        AbortSignal.timeout(5_000),
        originOnly,
      ),
    (error) => error instanceof ChannelError && error.code === 'unavailable',
  );
});

it('answers a server request that reuses a pending call id over stdio', async () => {
  const client = createMcpClient({
    transport: { type: 'stdio', command: process.execPath, args: [PING_COLLISION_SCRIPT] },
  });
  try {
    await client.connect();
    const result = await client.callTool('update_work_item', {}, { writeOperation: true });
    assert.deepEqual(JSON.parse(result.content[0].text), { ok: true, pingAnswered: true });
  } finally {
    await client.close();
  }
});

it('answers a server request that reuses a pending call id over HTTP/SSE', async () => {
  const posted = [];
  const client = createMcpClient({
    transport: { type: 'streamable-http', url: 'https://example.invalid/mcp' },
    async fetch(_url, options) {
      const msg = JSON.parse(options.body);
      posted.push(msg);
      if (msg.method === 'initialize') {
        return Response.json({
          jsonrpc: '2.0',
          id: msg.id,
          result: { protocolVersion: '2025-03-26' },
        });
      }
      if (msg.method === 'notifications/initialized') return new Response(null, { status: 202 });
      if (msg.method === 'tools/call') {
        const events = [
          { jsonrpc: '2.0', id: msg.id, method: 'ping' },
          {
            jsonrpc: '2.0',
            id: msg.id,
            result: { content: [{ type: 'text', text: JSON.stringify({ ok: true }) }] },
          },
        ]
          .map((event) => `event: message\ndata: ${JSON.stringify(event)}\n\n`)
          .join('');
        return new Response(events, { headers: { 'content-type': 'text/event-stream' } });
      }
      return new Response(null, { status: 202 });
    },
  });

  try {
    await client.connect();
    const result = await client.callTool('update_work_item', {}, { writeOperation: true });
    assert.deepEqual(JSON.parse(result.content[0].text), { ok: true });

    const callId = posted.find((msg) => msg.method === 'tools/call').id;
    const isReply = (msg) => msg.method === undefined && msg.id === callId;
    for (let attempt = 0; attempt < 50 && !posted.some(isReply); attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    const reply = posted.find(isReply);
    assert.ok(reply, 'the client must answer the server ping');
    assert.deepEqual(reply.result, {});
  } finally {
    await client.close();
  }
});
