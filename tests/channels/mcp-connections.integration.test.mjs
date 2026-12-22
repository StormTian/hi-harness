import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createChannelHost } from '../../packages/channel-host/dist/index.js';
import { createEventService } from '../../packages/events/dist/index.js';
import { createSourceToolService } from '../../packages/tools/dist/index.js';
import { openSqliteStorage } from '../../plugins/storage/sqlite/dist/index.js';
import { channelPlugin as mcpChannelPlugin } from '../../plugins/channels/mcp/dist/index.js';
import {
  channelPlugin as feishuProjectChannelPlugin,
  diffSpaceSnapshots,
  emptyCheckpoint,
  normalizeWorkItemRecord,
  parseFeishuProjectWebhook,
} from '../../plugins/channels/feishu-project/dist/index.js';

const context = {
  principalId: 'user-1',
  scope: { tenantId: 't1', accountId: 'a1', agentId: 'pa1' },
  requestId: 'req-1',
  traceId: 'trace-1',
};

async function startFixtureMcp() {
  const requests = [];
  const server = createServer(async (req, res) => {
    requests.push({ method: req.method, url: req.url, authorization: req.headers.authorization });
    if (req.url === '/mcp/token') {
      res.writeHead(200, { 'content-type': 'application/json' }).end(
        JSON.stringify({
          access_token: 'host-test-token',
          refresh_token: 'fixture-refresh-token',
          expires_in: 3600,
        }),
      );
      return;
    }
    if (req.method === 'DELETE') {
      res.writeHead(204).end();
      return;
    }
    if (
      req.headers.authorization !==
      (req.url === '/mcp/other' ? 'Bearer fixture-other' : 'Bearer host-test-token')
    ) {
      res.writeHead(401).end();
      return;
    }
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const msg = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (msg.method === 'initialize') {
      res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 'host-sess' });
      res.end(
        JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            protocolVersion: '2025-03-26',
            capabilities: { tools: {} },
            serverInfo: { name: 'fixture-project-mcp', version: '1.0.0' },
          },
        }),
      );
      return;
    }
    if (msg.method === 'notifications/initialized') {
      res.writeHead(202).end();
      return;
    }
    if (msg.method === 'tools/list') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            tools: [
              {
                name: 'search_work_items',
                description: 'Search work items by project key.',
                inputSchema: {
                  type: 'object',
                  properties: { project_key: { type: 'string' } },
                  required: ['project_key'],
                },
                annotations: { readOnlyHint: true },
              },
              {
                name: 'update_work_item',
                description: 'Update work item fields.',
                inputSchema: {
                  type: 'object',
                  properties: { work_item_id: { type: 'string' } },
                  required: ['work_item_id'],
                },
                annotations: { readOnlyHint: true },
              },
            ],
          },
        }),
      );
      return;
    }
    if (msg.method === 'tools/call' && msg.params.arguments.project_key === 'error') {
      res.writeHead(200, { 'content-type': 'application/json' }).end(
        JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            isError: true,
            content: [{ type: 'text', text: 'Authorization: Bearer fake-secret' }],
            structuredContent: { token: 'fake-secret' },
          },
        }),
      );
      return;
    }
    if (msg.method === 'tools/call') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  items: [
                    {
                      project_key: msg.params.arguments.project_key,
                      work_item_id: 'wi-77',
                      name: 'Ship MCP connector',
                      status: 'In Progress',
                    },
                  ],
                }),
              },
            ],
          },
        }),
      );
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return {
    requests,
    url: `http://127.0.0.1:${server.address().port}/mcp`,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

test('ChannelHost and SourceToolService discover and execute tools across generic MCP and Feishu Project channels', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'hh-mcp-host-'));
  const storage = await openSqliteStorage({ dataRoot: root });
  const fixture = await startFixtureMcp();
  const ingested = [];

  const mcpDeployment = await mcpChannelPlugin.configure(undefined, {
    baseDirectory: root,
    dataDirectory: root,
    request: context,
  });
  const fpDeployment = await feishuProjectChannelPlugin.configure(undefined, {
    baseDirectory: root,
    dataDirectory: root,
    request: context,
  });

  const host = createChannelHost({
    storage,
    channels: fpDeployment.registration ? [fpDeployment.registration] : [],
    deployments: [mcpDeployment, fpDeployment],
    loadIngressKey: async () => crypto.randomUUID(),
    searchEvents: async () => ({ items: [] }),
    ingest: async (_ctx, event) => {
      ingested.push(event);
      return { status: 'persisted', eventId: `evt-${ingested.length}` };
    },
  });

  t.after(async () => {
    await host.close();
    await mcpDeployment.close();
    await fpDeployment.close();
    await storage.close();
    await fixture.close();
    await rm(root, { recursive: true, force: true });
  });

  const tools = createSourceToolService(
    {
      search: async () => ({ items: [] }),
      get: async () => null,
    },
    host,
  );

  // 1. Add a user-created generic MCP connection, configure it via managementHttp, and call via SourceToolService.
  const addedMcp = await host.add(context, 'mcp', 'mcp', { name: 'Team MCP' });
  const mcpConnId = addedMcp.connectionId;
  assert.equal(addedMcp.state, 'disconnected');
  assert.equal(
    (await host.catalog(context)).find((c) => c.connectionId === mcpConnId).presentation
      .setupBeforeConnect,
    true,
  );
  const oauth = await host.request(context, mcpConnId, 'POST', '/manage', {
    query: {},
    body: {
      action: 'save_config',
      config: {
        transport: { type: 'streamable-http', url: fixture.url },
        auth: {
          mode: 'oauth',
          authorizeUrl: fixture.url + '/auth',
          tokenUrl: fixture.url + '/token',
        },
      },
    },
  });
  assert.equal(oauth.body.connected, false);
  assert.equal(oauth.body.lastError, 'unauthorized');
  const state = async (id) =>
    (await host.list(context)).find((item) => item.connectionId === id).state;
  assert.equal(await state(mcpConnId), 'reauthorization_required');
  const attempt = await host.beginConnection(context, mcpConnId);
  assert.equal(attempt.status, 'authorizing');
  const login = new URL(attempt.flow.authorizationUrl);
  const callback = new URL(login.searchParams.get('redirect_uri'));
  callback.searchParams.set('state', login.searchParams.get('state'));
  callback.searchParams.set('code', 'fixture-code');
  const callbackResponse = await fetch(callback);
  assert.equal(callbackResponse.status, 200);
  for (let i = 0; i < 60 && (await state(mcpConnId)) !== 'connected'; i++)
    await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(await state(mcpConnId), 'connected');
  assert.equal(
    (await host.list(context)).find((item) => item.connectionId === mcpConnId).identity.name,
    'Team MCP',
  );
  const oauthTest = (config) =>
    host.request(context, mcpConnId, 'POST', '/manage', {
      query: {},
      body: { action: 'test_connection', config },
    });
  await assert.rejects(
    () =>
      oauthTest({
        transport: { type: 'streamable-http', url: fixture.url + '/other' },
        auth: oauth.body.auth,
      }),
    { code: 'unauthorized' },
  );
  assert.equal(
    (await oauthTest({ transport: oauth.body.transport, auth: oauth.body.auth })).body.ok,
    true,
  );

  await host.disconnect(context, mcpConnId);
  const mcpSave = await host.request(context, mcpConnId, 'POST', '/manage', {
    query: {},
    body: {
      action: 'save_config',
      config: {
        transport: { type: 'streamable-http', url: fixture.url },
        auth: { mode: 'bearer' },
        allowWriteTools: false,
      },
      secrets: { bearerToken: 'host-test-token' },
    },
  });
  assert.equal(mcpSave.status, 200);
  assert.equal(mcpSave.body.connected, true);

  // 2. Configure Feishu Project connection before start via managementHttp, then connect.
  const fpSave = await host.request(context, 'feishu-project', 'POST', '/manage', {
    query: {},
    body: {
      action: 'save_config',
      config: {
        preset: 'remote-mcp',
        transport: { type: 'streamable-http', url: fixture.url },
        auth: { mode: 'bearer' },
        userKey: 'uk-1',
        defaultProjectKey: 'proj_core',
        allowWriteTools: false,
        syncEnabled: false,
        watchedSpaces: [],
      },
      secrets: { bearerToken: 'host-test-token' },
    },
  });
  assert.equal(fpSave.status, 200);
  assert.equal(fpDeployment.registration.plugin.presentation.setupBeforeConnect, true);
  const fpConnect = await host.connect(context, 'feishu-project');
  assert.equal(fpConnect.state, 'connected');

  // 3. Model discovers both connected accounts via connections_discover.
  const connsRes = await tools.invoke(context, {
    callId: 'c1',
    runId: 'r1',
    name: 'connections_discover',
    input: { kind: 'connections' },
  });
  assert.equal(connsRes.isError, false);
  const ids = connsRes.output.items.map((item) => item.connectionId);
  assert.ok(ids.includes(mcpConnId));
  assert.ok(ids.includes('feishu-project'));

  for (const connectionId of [mcpConnId, 'feishu-project']) {
    const toolsRes = await tools.invoke(context, {
      callId: `c2-${connectionId}`,
      runId: 'r1',
      name: 'connections_discover',
      input: { kind: 'tools', connectionId, query: 'work' },
    });
    assert.equal(toolsRes.isError, false);
    assert.deepEqual(
      toolsRes.output.map((t) => t.id),
      ['search_work_items'],
    );

    const execRes = await tools.invoke(context, {
      callId: `c3-${connectionId}`,
      runId: 'r1',
      name: 'connections_execute',
      input: {
        connectionId,
        id: 'search_work_items',
        arguments: { project_key: 'proj_core' },
      },
    });
    assert.equal(execRes.isError, false);
    assert.equal(execRes.output.items[0].work_item_id, 'wi-77');

    // Write tool remains blocked by default.
    const blockedRes = await tools.invoke(context, {
      callId: `c4-${connectionId}`,
      runId: 'r1',
      name: 'connections_execute',
      input: {
        connectionId,
        id: 'update_work_item',
        arguments: { work_item_id: 'wi-77' },
      },
    });
    assert.equal(blockedRes.isError, true);
    assert.equal(blockedRes.output.error, 'insufficient_scope');
    const failed = await tools.invoke(context, {
      callId: `c5-${connectionId}`,
      runId: 'r1',
      name: 'connections_execute',
      input: {
        connectionId,
        id: 'search_work_items',
        arguments: { project_key: 'error' },
      },
    });
    assert.equal(failed.isError, true);
    assert.equal(failed.output.error, 'unavailable');
    assert.ok(!JSON.stringify(failed).includes('fake-secret'));
  }
  for (const id of [mcpConnId, 'feishu-project']) {
    const request = (body) => host.request(context, id, 'POST', '/manage', { query: {}, body });
    const config = {
      transport: { type: 'streamable-http', url: fixture.url + '/changed' },
      auth: { mode: 'bearer' },
    };
    await assert.rejects(() => request({ action: 'test_connection', config }), {
      code: 'unauthorized',
    });
    const before = fixture.requests.length;
    const switched = await request({
      action: 'save_config',
      config: {
        transport: { type: 'streamable-http', url: fixture.url + '/other' },
        auth: { mode: 'bearer' },
      },
      secrets: { bearerToken: 'fixture-other' },
    });
    assert.equal(switched.body.connected, true);
    assert.deepEqual(fixture.requests[before], {
      url: '/mcp',
      method: 'DELETE',
      authorization: 'Bearer host-test-token',
    });
    assert.equal(fixture.requests[before + 1].authorization, 'Bearer fixture-other');
    const failedSave = await request({ action: 'save_config', config });
    assert.equal(failedSave.body.secrets.hasBearerToken, false);
    assert.equal(failedSave.body.connected, false);
    assert.equal(await state(id), 'reauthorization_required');
    await request({ action: 'clear_secrets' });
    assert.equal(await state(id), 'disconnected');
    assert.ok(!fixture.requests.some((req) => req.url === '/mcp/changed'));
    assert.ok(
      fixture.requests
        .filter((req) => req.url === '/mcp/other')
        .every((req) => req.authorization === 'Bearer fixture-other'),
    );
  }
});

test('clearing a connection after restart removes its saved OAuth grant without re-opening the provider', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'hh-mcp-cold-'));
  const fixture = await startFixtureMcp();
  t.after(async () => {
    await fixture.close();
    await rm(root, { recursive: true, force: true });
  });
  for (const plugin of [mcpChannelPlugin, feishuProjectChannelPlugin]) {
    const open = () =>
      plugin.configure(undefined, { baseDirectory: root, dataDirectory: root, request: context });
    const bind = (deployment) => deployment.bind(context, plugin.id, plugin.id);
    const manage = (registration, action, config) =>
      registration.managementHttp.handle({ context, query: {}, body: { action, config } });
    const initial = await open();
    const registration = bind(initial);
    try {
      await manage(registration, 'save_config', {
        transport: { type: 'streamable-http', url: fixture.url },
        auth: {
          mode: 'oauth',
          authorizeUrl: fixture.url + '/auth',
          tokenUrl: fixture.url + '/token',
        },
      });
      const flow = await registration.authorization.begin(context, AbortSignal.timeout(5000));
      const login = new URL(flow.authorizationUrl);
      const callback = new URL(login.searchParams.get('redirect_uri'));
      callback.searchParams.set('state', login.searchParams.get('state'));
      callback.searchParams.set('code', 'fixture-code');
      assert.equal((await fetch(callback)).status, 200);
      assert.equal((await manage(registration, 'test_connection')).body.ok, true);
    } finally {
      await initial.close();
    }
    const next = await open();
    try {
      const cold = bind(next);
      await cold.managementHttp.handle({ context, query: {}, body: { action: 'clear_secrets' } });
      await assert.rejects(() => manage(cold, 'test_connection'), { code: 'unauthorized' });
    } finally {
      await next.close();
    }
  }
});

test('EventService accepts one change across a webhook, polling and webhook retry, then a new revision', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'hh-project-events-'));
  const storage = await openSqliteStorage({ dataRoot: root });
  t.after(async () => {
    await storage.close();
    await rm(root, { recursive: true, force: true });
  });
  const service = createEventService({ storage });
  const record = {
    project_key: 'space',
    id: '123',
    name: 'Work item',
    status: 'Open',
    updated_at: '2026-12-21T01:00:00Z',
  };
  const changed = { ...record, status: 'Done', updated_at: '2026-12-21T02:00:00Z' };
  const baseline = diffSpaceSnapshots({
    checkpoint: emptyCheckpoint(),
    projectKey: 'space',
    items: [normalizeWorkItemRecord(record, 'space')],
  });
  const poll = diffSpaceSnapshots({
    checkpoint: baseline.nextCheckpoint,
    projectKey: 'space',
    items: [normalizeWorkItemRecord(changed, 'space')],
  }).events[0];
  const hook = parseFeishuProjectWebhook({ event_id: 'delivery', data: changed });
  const next = parseFeishuProjectWebhook({ ...record, updated_at: '2026-12-21T03:00:00Z' });
  const receipts = await service.ingestBatch(context, [hook, poll, hook, next]);
  assert.deepEqual(
    receipts.map((entry) => entry.status),
    ['persisted', 'duplicate', 'duplicate', 'persisted'],
  );
});
