import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { ChannelError } from '@hi-harness/contracts';
import {
  channelPlugin,
  diffSpaceSnapshots,
  emptyCheckpoint,
  fetchWatchedSpaceViaMcp,
  manifest,
  normalizeWorkItemRecord,
  parseFeishuProjectWebhook,
  watchSpaceFilter,
} from '../dist/index.js';

const MOCK_STDIO_SCRIPT = fileURLToPath(
  new URL('../../../../packages/mcp-client/tests/fixtures/mock-stdio-mcp.mjs', import.meta.url),
);

const context = {
  scope: { tenantId: 't1', accountId: 'a1', agentId: 'pa1' },
  principalId: 'user-1',
};

async function startMockFeishuProjectMcp() {
  let round = 1;
  let unstructured = false;
  let queryStatus = 200;
  const server = createServer(async (req, res) => {
    if (req.method === 'DELETE') {
      res.writeHead(204).end();
      return;
    }
    if (req.headers.authorization !== 'Bearer fp-token-1') {
      res.writeHead(401).end();
      return;
    }
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const msg = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (msg.method === 'initialize') {
      res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 'fp-sess-1' });
      res.end(
        JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            protocolVersion: '2025-03-26',
            capabilities: { tools: {} },
            serverInfo: { name: 'feishu-project-mcp', version: '2.0.0' },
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
                description: 'Query Feishu Project work items in a watched space.',
                inputSchema: {
                  type: 'object',
                  properties: {
                    project_key: { type: 'string' },
                    user_key: { type: 'string' },
                  },
                  required: ['project_key'],
                },
                annotations: { readOnlyHint: true },
              },
              {
                name: 'transition_work_item',
                description: 'Advance a work item to the next workflow node.',
                inputSchema: {
                  type: 'object',
                  properties: {
                    project_key: { type: 'string' },
                    work_item_id: { type: 'string' },
                    node: { type: 'string' },
                  },
                  required: ['project_key', 'work_item_id', 'node'],
                },
                annotations: { readOnlyHint: false },
              },
            ],
          },
        }),
      );
      return;
    }
    if (msg.method === 'tools/call') {
      if (queryStatus !== 200) {
        res.writeHead(queryStatus).end();
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      if (msg.params.name === 'search_work_items') {
        if (unstructured) {
          res.end(
            JSON.stringify({
              jsonrpc: '2.0',
              id: msg.id,
              result: {
                content: [
                  { type: 'text', text: '# Work Items\n- Payment retry refactor (in progress)' },
                ],
              },
            }),
          );
          return;
        }
        const items =
          round === 1
            ? [
                {
                  project_key: msg.params.arguments.project_key,
                  work_item_id: '1001',
                  work_item_type_key: 'story',
                  name: 'Payment callback idempotency',
                  work_item_status: { label: 'In Progress' },
                  current_node: { name: 'Tech Review' },
                  owners: [{ name: 'Bob', user_key: 'uk-bob' }],
                  updated_at: '2026-12-21T08:00:00.000Z',
                  comment_count: 1,
                },
              ]
            : [
                {
                  project_key: msg.params.arguments.project_key,
                  work_item_id: '1001',
                  work_item_type_key: 'story',
                  name: 'Payment callback idempotency',
                  work_item_status: { label: 'In Progress' },
                  current_node: { name: 'Development' },
                  owners: [{ name: 'Alice' }, { name: 'Bob', user_key: 'uk-bob' }],
                  updated_at: '2026-12-21T09:00:00.000Z',
                  comment_count: 2,
                },
                {
                  project_key: msg.params.arguments.project_key,
                  work_item_id: '1002',
                  work_item_type_key: 'bug',
                  name: 'Fix timeout on webhook retry',
                  work_item_status: { label: 'Open' },
                  current_node: { name: 'Triage' },
                  owners: [{ name: 'Bob', user_key: 'uk-bob' }],
                  updated_at: '2026-12-21T09:05:00.000Z',
                  comment_count: 0,
                },
              ];
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            result: { content: [{ type: 'text', text: JSON.stringify({ items }) }] },
          }),
        );
        return;
      }
      res.end(
        JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          result: { content: [{ type: 'text', text: JSON.stringify({ ok: true }) }] },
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
    url: `http://127.0.0.1:${server.address().port}/mcp`,
    setQueryStatus: (value) => {
      queryStatus = value;
    },
    setRound: (value) => {
      round = value;
    },
    setUnstructured: (value) => {
      unstructured = value;
    },
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

describe('@hi-harness/channel-feishu-project', () => {
  it('syncs watched spaces over remote MCP with quiet baseline, incremental diffs, webhook ingress, and write gating', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'hh-fp-channel-'));
    const remote = await startMockFeishuProjectMcp();
    const deployment = await channelPlugin.configure(undefined, {
      baseDirectory: dir,
      dataDirectory: dir,
      request: context,
    });
    const controller = new AbortController();
    const published = [];
    let checkpoint = null;

    try {
      const registration = deployment.bind(context, manifest.id, manifest.id);
      await registration.managementHttp.handle({
        context,
        query: {},
        body: {
          action: 'save_config',
          config: {
            preset: 'remote-mcp',
            transport: { type: 'streamable-http', url: remote.url },
            auth: { mode: 'bearer' },
            userKey: 'uk-bob',
            defaultProjectKey: 'proj_pay',
            allowWriteTools: false,
            syncEnabled: true,
            syncIntervalSeconds: 600,
            watchedSpaces: [{ projectKey: 'proj_pay', label: 'Payments', onlyMine: true }],
          },
          secrets: { bearerToken: 'fp-token-1' },
        },
      });

      const probe = await registration.managementHttp.handle({
        context,
        query: {},
        body: { action: 'test_connection' },
      });
      assert.equal(probe.body.syncVerified, true);
      assert.equal(checkpoint, null);
      const adapter = await registration.plugin.create({
        request: context,
        signal: controller.signal,
        config: {},
        publish: async (event) => {
          published.push(event);
          return { eventId: `evt-${published.length}`, status: 'persisted' };
        },
        publishBatch: async (events) =>
          events.map((event) => {
            published.push(event);
            return { eventId: `evt-${published.length}`, status: 'persisted' };
          }),
        loadCheckpoint: async () => checkpoint,
        saveCheckpoint: async (_connId, value) => {
          checkpoint = value;
        },
      });

      await adapter.start({
        connectionId: manifest.id,
        pluginId: manifest.id,
        state: 'connecting',
      });

      // Write tool is blocked while allowWriteTools is false.
      await assert.rejects(
        () =>
          adapter.invokeTool('transition_work_item', {
            project_key: 'proj_pay',
            work_item_id: '1001',
            node: 'QA',
          }),
        (error) => error instanceof ChannelError && error.code === 'insufficient_scope',
      );

      // First sync builds baseline quietly without emitting backlog events.
      await adapter.sync({
        groupId: 'work_items',
        signal: controller.signal,
        progress: () => {},
      });
      assert.equal(published.length, 0);
      assert.equal(checkpoint.initializedSpaces.proj_pay, true);

      // Second sync detects node transition + owner + comment on 1001 and newly assigned 1002.
      remote.setRound(2);
      await adapter.sync({
        groupId: 'work_items',
        signal: controller.signal,
        progress: () => {},
      });
      assert.equal(published.length, 2);
      assert.equal(published[0].client.app, 'feishu-project.work_items');
      assert.equal(published[0].client.detail.source_conversation_id, 'proj_pay:1001');
      assert.deepEqual(published[0].body.changes, [
        'node_transition',
        'owner_changed',
        'comment_added',
      ]);
      assert.equal(published[1].client.detail.source_conversation_id, 'proj_pay:1002');
      assert.deepEqual(published[1].body.changes, ['created_or_assigned']);

      // A failed space is visible to the host and leaves its last complete checkpoint intact.
      remote.setUnstructured(true);
      const savedCheckpoint = structuredClone(checkpoint);
      await assert.rejects(() =>
        adapter.sync({ groupId: 'work_items', signal: controller.signal, progress: () => {} }),
      );
      assert.deepEqual(checkpoint, savedCheckpoint);
      const cfgView = await adapter.queryHttp('/manage', {
        context,
        query: {},
        body: { action: 'get_config' },
      });
      assert.equal(cfgView.body.syncDiagnostic, 'unstructured_mcp_output');

      const failedProbe = await registration.managementHttp.handle({
        context,
        query: {},
        body: { action: 'test_connection' },
      });
      assert.equal(failedProbe.body.ok, false);
      assert.equal(failedProbe.body.syncDiagnostics.proj_pay, 'unstructured_mcp_output');
      assert.deepEqual(checkpoint, savedCheckpoint);
      remote.setUnstructured(false);
      for (const [status, code] of [
        [401, 'unauthorized'],
        [403, 'insufficient_scope'],
      ]) {
        remote.setQueryStatus(status);
        await assert.rejects(adapter.sync(), { code });
        assert.deepEqual(checkpoint, savedCheckpoint);
      }
      remote.setQueryStatus(200);
      await assert.rejects(
        registration.managementHttp.handle({
          context,
          query: {},
          body: {
            action: 'save_watch',
            watchedSpaces: [
              { projectKey: 'proj_pay', viewIds: ['v1'] },
              { projectKey: 'proj_pay', viewIds: ['v2'] },
            ],
          },
        }),
        { code: 'invalid_input' },
      );
      const watch = async (enabled) =>
        registration.managementHttp.handle({
          context,
          query: {},
          body: {
            action: 'save_watch',
            syncEnabled: enabled,
            syncIntervalSeconds: 30,
            watchedSpaces: [{ projectKey: 'proj_pay', onlyMine: true, workItemTypes: ['story'] }],
          },
        });
      await watch(false);
      await adapter.sync();
      assert.deepEqual(checkpoint, savedCheckpoint);
      await watch(true);
      // A rescheduled worker applies the narrower scope immediately without manual sync.
      for (let i = 0; i < 80 && checkpoint.snapshots['proj_pay:1002']; i++)
        await new Promise((resolve) => setTimeout(resolve, 25));
      assert.equal(checkpoint.snapshots['proj_pay:1002'], undefined);
      assert.ok(checkpoint.snapshots['proj_pay:1001']);
      assert.equal(published.length, 2);
      // Real-time webhook delivery uses the same app and source_conversation_id contract.
      const receipts = await adapter.receive({
        event_id: 'wh-evt-99',
        event_type: 'work_item.node_transition',
        data: {
          project_key: 'proj_pay',
          work_item_id: '1001',
          work_item_type_key: 'story',
          name: 'Payment callback idempotency',
          current_node: 'QA Testing',
          updated_at: '2026-12-21T10:00:00.000Z',
        },
      });
      assert.equal(receipts.length, 1);
      assert.match(published[2].request_id, /^fp:[a-f0-9]+$/);
      assert.equal(published[2].client.detail.source_conversation_id, 'proj_pay:1001');

      await adapter.stop(manifest.id);
    } finally {
      controller.abort();
      await deployment.close();
      await remote.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('supports local Meegle Stdio CLI preset with injected plugin credentials', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'hh-fp-stdio-'));
    const deployment = await channelPlugin.configure(undefined, {
      baseDirectory: dir,
      dataDirectory: dir,
      request: context,
    });
    const controller = new AbortController();

    try {
      const registration = deployment.bind(context, manifest.id, manifest.id);
      await registration.managementHttp.handle({
        context,
        query: {},
        body: {
          action: 'save_config',
          config: {
            preset: 'meegle-cli',
            transport: {
              type: 'stdio',
              command: process.execPath,
              args: [MOCK_STDIO_SCRIPT],
            },
            auth: { mode: 'none' },
            userKey: 'uk-local',
            defaultProjectKey: 'proj_local',
            allowWriteTools: true,
            syncEnabled: false,
            watchedSpaces: [],
          },
          secrets: {
            pluginId: 'MII_TEST_PLUGIN',
            pluginSecret: 'SECRET_TEST_VALUE',
            secretEnv: { MCP_SECRET_TOKEN: 'meegle-env-secret' },
          },
        },
      });

      const adapter = await registration.plugin.create({
        request: context,
        signal: controller.signal,
        config: {},
        publish: async () => ({ eventId: 'e1', status: 'persisted' }),
        publishBatch: async () => [],
        loadCheckpoint: async () => null,
        saveCheckpoint: async () => {},
      });
      await adapter.start({
        connectionId: manifest.id,
        pluginId: manifest.id,
        state: 'connecting',
      });
      assert.match(adapter.account(), /uk-local · meegle-cli/);
      const items = await adapter.invokeTool('list_work_items', { projectKey: 'proj_local' });
      assert.equal(items.projectKey, 'proj_local');
      const probe = await adapter.invokeTool('read_env_probe', {});
      assert.equal(probe.secretToken, 'meegle-env-secret');
      await registration.managementHttp.handle({
        context,
        query: {},
        body: { action: 'clear_secrets' },
      });
      await assert.rejects(() => adapter.invokeTool('read_env_probe', {}), {
        code: 'not_connected',
      });
      await adapter.stop(manifest.id);
    } finally {
      controller.abort();
      await deployment.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('produces deterministic diff events and parses webhook payloads', () => {
    const initial = normalizeWorkItemRecord(
      {
        project_key: 'p1',
        work_item_id: 'w1',
        name: 'Release checklist',
        status: 'Open',
        updated_at: '2026-12-21T01:00:00.000Z',
      },
      'p1',
    );
    const baseline = diffSpaceSnapshots({
      checkpoint: emptyCheckpoint(),
      projectKey: 'p1',
      items: [initial],
    });
    assert.equal(baseline.baselineEstablished, true);
    assert.equal(baseline.events.length, 0);

    const updated = normalizeWorkItemRecord(
      {
        project_key: 'p1',
        work_item_id: 'w1',
        name: 'Release checklist',
        status: 'Done',
        updated_at: '2026-12-21T02:00:00.000Z',
      },
      'p1',
    );
    const diff = diffSpaceSnapshots({
      checkpoint: baseline.nextCheckpoint,
      projectKey: 'p1',
      items: [updated],
    });
    assert.equal(diff.events.length, 1);
    assert.deepEqual(diff.events[0].body.changes, ['status_changed']);

    const webhookEvent = parseFeishuProjectWebhook({
      event_id: 'abc',
      event_type: 'status_changed',
      data: { project_key: 'p1', work_item_id: 'w1', title: 'Release checklist', status: 'Done' },
    });
    assert.equal(webhookEvent.request_id, 'fp-wh:abc');
    const flat = { project_key: 'p1', id: 'w1', title: 'Release checklist', status: 'Done' };
    const versioned = parseFeishuProjectWebhook({
      ...flat,
      event_id: 'abc',
      event_type: 'work_item.updated',
      updated_at: '2026-12-21T02:00:00Z',
    });
    assert.equal(versioned.request_id, diff.events[0].request_id);
    assert.deepEqual(versioned.body.changes, ['updated']);
    assert.deepEqual(parseFeishuProjectWebhook(flat).body.changes, ['updated']);
    assert.notEqual(
      parseFeishuProjectWebhook(flat).request_id,
      parseFeishuProjectWebhook({ ...flat, status: 'Open' }).request_id,
    );
  });
});

function syncFixture({ properties = {}, required = [], execute, space = {}, userKey }) {
  const tool = {
    name: 'query_work_items',
    access: 'read',
    inputSchema: {
      properties: { project_key: {}, ...properties },
      required: ['project_key', ...required],
    },
  };
  return fetchWatchedSpaceViaMcp({
    catalog: { listAll: async () => [tool], execute: async (_name, args) => execute(args) },
    space: { projectKey: 'p1', onlyMine: false, ...space },
    userKey,
    signal: AbortSignal.timeout(2000),
  });
}

it('merges paginated single-view queries and checks type and assignee using stable IDs', async () => {
  const calls = [];
  const row = (id, key = 'uk-1', type = 'story') => ({
    id,
    title: 'Issue',
    owners: [{ name: 'Sam', user_key: key }],
    work_item_type_key: type,
  });
  const result = await syncFixture({
    properties: { view_id: {}, cursor: {}, user_key: {} },
    userKey: 'uk-1',
    space: { viewIds: ['v1', 'v2'], onlyMine: true, workItemTypes: ['story'] },
    execute(args) {
      calls.push(args);
      return args.cursor
        ? { items: [row(args.view_id), row('foreign', 'uk-2')], has_more: false }
        : {
            data: {
              items: [row('shared'), row('other', 'uk-1', 'bug')],
              has_more: true,
              next_cursor: 'more',
            },
          };
    },
  });
  assert.equal(calls.length, 4);
  assert.deepEqual(
    result.items.map((item) => item.workItemId),
    ['shared', 'v1', 'v2'],
  );
});

it('rejects incomplete pages, missing query parameters and unverifiable filters without partial results', async () => {
  const row = { id: '1', title: 'Issue', owners: [{ name: 'Sam' }] };
  for (const [reason, input] of [
    ['missing_user_key', { space: { onlyMine: true } }],
    ['unsupported_filters', { space: { onlyMine: true }, userKey: 'Sam' }],
    ['unsupported_filters', { space: { viewIds: ['v1'] } }],
    ['unsupported_filters', { space: { workItemTypes: ['story'] } }],
    [
      'unsupported_arguments',
      {
        properties: { mql: {} },
        required: ['mql'],
        execute: () => assert.fail('must not execute'),
      },
    ],
    ['incomplete_page', { execute: () => ({ items: [row], has_more: true }) }],
    [
      'incomplete_page',
      { properties: { cursor: {} }, execute: () => ({ items: [row], nextCursor: 'repeat' }) },
    ],
    ['incomplete_page', { properties: { page_num: {} }, execute: () => ({ items: [row] }) }],
    ['unstructured_mcp_output', { execute: () => ({ items: [row, {}] }) }],
  ]) {
    const result = await syncFixture({ execute: () => ({ items: [row] }), ...input });
    assert.equal(result.reason, reason);
    assert.deepEqual(result.items, []);
  }
});

it('uses MQL for the first page and the session with group ID for later pages', async () => {
  const calls = [];
  const result = await syncFixture({
    properties: { mql: {}, session_id: {}, group_pagination_list: {} },
    space: { mql: 'SELECT * FROM story' },
    execute(args) {
      calls.push(args);
      if (args.session_id)
        return { items: [{ id: '51', title: 'Last' }], session_id: null, list: null };
      return {
        session_id: 's',
        list: [{ count: 51, group_infos: [{ group_id: '1' }] }],
        items: Array.from({ length: 50 }, (_, i) => ({ id: String(i + 1), title: 'First page' })),
      };
    },
  });
  assert.equal(result.items.length, 51);
  assert.deepEqual(calls, [
    { project_key: 'p1', mql: 'SELECT * FROM story' },
    { project_key: 'p1', session_id: 's', group_pagination_list: [{ group_id: '1', page_num: 2 }] },
  ]);
});

it('keeps paging a full page without pagination metadata until a short page', async () => {
  const calls = [];
  const result = await syncFixture({
    properties: { page_num: {}, page_size: {} },
    execute(args) {
      calls.push(args);
      const rows =
        args.page_num === 1
          ? Array.from({ length: 50 }, (_, i) => ({ id: `a${i}`, title: 'First page' }))
          : Array.from({ length: 10 }, (_, i) => ({ id: `b${i}`, title: 'Second page' }));
      return { items: rows };
    },
  });
  assert.equal(result.structured, true);
  assert.equal(result.items.length, 60);
  assert.deepEqual(
    calls.map((args) => args.page_num),
    [1, 2],
  );
});

it('rejects a repeated full page instead of treating it as a complete space', async () => {
  const result = await syncFixture({
    properties: { page_num: {}, page_size: {} },
    execute: () => ({
      items: Array.from({ length: 50 }, (_, i) => ({ id: `a${i}`, title: 'Same page' })),
    }),
  });
  assert.equal(result.structured, false);
  assert.equal(result.reason, 'incomplete_page');
  assert.deepEqual(result.items, []);
});

it('stops on an explicit end signal even when the page is full', async () => {
  const calls = [];
  const result = await syncFixture({
    properties: { page_num: {}, page_size: {} },
    execute(args) {
      calls.push(args);
      return {
        items: Array.from({ length: 50 }, (_, i) => ({ id: `a${i}`, title: 'Page' })),
        has_more: false,
      };
    },
  });
  assert.equal(result.structured, true);
  assert.equal(result.items.length, 50);
  assert.equal(calls.length, 1);
});

it('rejects a page that declares more rows than the reported total', async () => {
  const result = await syncFixture({
    properties: { page_num: {}, page_size: {} },
    execute: () => ({
      items: Array.from({ length: 50 }, (_, i) => ({ id: `a${i}`, title: 'Page' })),
      has_more: true,
      total: 50,
    }),
  });
  assert.equal(result.structured, false);
  assert.equal(result.reason, 'incomplete_page');
  assert.deepEqual(result.items, []);
});

/** Issues a replacement grant without contacting a real authorization server. */
async function startMockOAuthTokenServer() {
  const server = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        access_token: 'fp-access-2',
        refresh_token: 'fp-refresh-2',
        expires_in: 3600,
      }),
    );
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return {
    base: `http://127.0.0.1:${server.address().port}`,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

async function withManagement(handle) {
  const dir = await mkdtemp(join(tmpdir(), 'hh-fp-manage-'));
  const deployment = await channelPlugin.configure(undefined, {
    baseDirectory: dir,
    dataDirectory: dir,
    request: context,
  });
  try {
    const registration = deployment.bind(context, manifest.id, manifest.id);
    await handle(
      (body) => registration.managementHttp.handle({ context, query: {}, body }),
      registration,
    );
  } finally {
    await deployment.close();
    await rm(dir, { recursive: true, force: true });
  }
}

const connectionConfig = {
  preset: 'remote-mcp',
  transport: { type: 'streamable-http', url: 'https://mcp.example.com/mcp' },
  auth: { mode: 'bearer' },
  allowWriteTools: false,
  allowedWriteTools: [],
  syncEnabled: true,
  syncIntervalSeconds: 600,
  watchedSpaces: [{ projectKey: 'proj_a', onlyMine: true }],
};

it('keeps the latest watch settings when a stale connection form saves', async () => {
  await withManagement(async (manage) => {
    await manage({
      action: 'save_config',
      config: connectionConfig,
      secrets: { bearerToken: 'token-1' },
    });

    // The watch form saves a newer scope from its own contribution.
    await manage({
      action: 'save_watch',
      watchedSpaces: [{ projectKey: 'proj_b', onlyMine: false }],
      syncEnabled: false,
      syncIntervalSeconds: 30,
    });

    // The connection form still holds the old snapshot and saves an unrelated field.
    const saved = await manage({
      action: 'save_config',
      config: { ...connectionConfig, requestTimeoutMs: 30_000 },
    });
    assert.equal(saved.status, 200);
    assert.deepEqual(saved.body.watchedSpaces, [{ projectKey: 'proj_b', onlyMine: false }]);
    assert.equal(saved.body.syncEnabled, false);
    assert.equal(saved.body.syncIntervalSeconds, 30);

    const view = await manage({ action: 'get_config' });
    assert.deepEqual(view.body.watchedSpaces, [{ projectKey: 'proj_b', onlyMine: false }]);
    assert.equal(view.body.syncEnabled, false);
    assert.equal(view.body.syncIntervalSeconds, 30);
  });
});

it('starts a quiet baseline when the authorization scope changes', async () => {
  await withManagement(async (manage) => {
    const space = { projectKey: 'proj_a', onlyMine: true };
    const filterFor = (scopeId) =>
      watchSpaceFilter({ ...connectionConfig, authScopeId: scopeId }, space);

    const first = await manage({
      action: 'save_config',
      config: connectionConfig,
      secrets: { bearerToken: 'token-1' },
    });
    const scopeA = first.body.authScopeId;
    assert.equal(typeof scopeA, 'string');

    // Saving an unrelated field keeps the same scope, so the baseline survives.
    const same = await manage({
      action: 'save_config',
      config: { ...connectionConfig, requestTimeoutMs: 45_000 },
    });
    assert.equal(same.body.authScopeId, scopeA);
    assert.equal(filterFor(same.body.authScopeId), filterFor(scopeA));

    // Replacing the credential changes the scope and therefore the baseline identity.
    const replaced = await manage({
      action: 'save_config',
      config: connectionConfig,
      secrets: { bearerToken: 'token-2' },
    });
    const scopeB = replaced.body.authScopeId;
    assert.notEqual(scopeB, scopeA);
    assert.notEqual(filterFor(scopeB), filterFor(scopeA));

    const item = (status) => [
      normalizeWorkItemRecord(
        { project_key: 'proj_a', work_item_id: 'w1', name: 'Item', status },
        'proj_a',
      ),
    ];
    const baseline = diffSpaceSnapshots({
      checkpoint: emptyCheckpoint(),
      projectKey: 'proj_a',
      filter: filterFor(scopeA),
      items: item('Open'),
    });
    assert.equal(baseline.events.length, 0);

    // The same scope keeps reporting incremental changes.
    const incremental = diffSpaceSnapshots({
      checkpoint: baseline.nextCheckpoint,
      projectKey: 'proj_a',
      filter: filterFor(scopeA),
      items: item('Done'),
    });
    assert.equal(incremental.events.length, 1);

    // A changed scope re-establishes the baseline instead of reporting the new scope.
    const rescoped = diffSpaceSnapshots({
      checkpoint: incremental.nextCheckpoint,
      projectKey: 'proj_a',
      filter: filterFor(scopeB),
      items: item('Done'),
    });
    assert.equal(rescoped.events.length, 0);
    assert.equal(rescoped.baselineEstablished, true);
  });
});

it('keeps the saved scope when a reauthorization is cancelled', async () => {
  await withManagement(async (manage, registration) => {
    const space = { projectKey: 'proj_a', onlyMine: true };
    const filterFor = (scopeId) =>
      watchSpaceFilter({ ...connectionConfig, authScopeId: scopeId }, space);
    const saved = await manage({
      action: 'save_config',
      config: {
        ...connectionConfig,
        auth: {
          mode: 'oauth',
          authorizeUrl: 'https://auth.example.com/authorize',
          tokenUrl: 'https://auth.example.com/token',
        },
      },
    });
    const scopeA = saved.body.authScopeId;
    assert.equal(typeof scopeA, 'string');

    // The user starts a reauthorization and abandons it before the grant changes.
    const controller = new AbortController();
    const flow = await registration.authorization.begin(context, controller.signal);
    assert.equal(await registration.authorization.status(context, flow.flowId), 'pending');
    controller.abort();
    assert.equal(await registration.authorization.status(context, flow.flowId), 'expired');

    // The broker kept the existing grant, so the reconnect keeps the saved baseline.
    const reconnected = await manage({ action: 'get_config' });
    assert.equal(reconnected.body.authScopeId, scopeA);
    assert.equal(filterFor(reconnected.body.authScopeId), filterFor(scopeA));

    const item = (status) => [
      normalizeWorkItemRecord(
        { project_key: 'proj_a', work_item_id: 'w1', name: 'Item', status },
        'proj_a',
      ),
    ];
    const baseline = diffSpaceSnapshots({
      checkpoint: emptyCheckpoint(),
      projectKey: 'proj_a',
      filter: filterFor(scopeA),
      items: item('Open'),
    });
    const incremental = diffSpaceSnapshots({
      checkpoint: baseline.nextCheckpoint,
      projectKey: 'proj_a',
      filter: filterFor(reconnected.body.authScopeId),
      items: item('Done'),
    });
    assert.equal(incremental.events.length, 1);
    assert.equal(incremental.baselineEstablished, false);
  });
});

it('rotates the scope once when a reauthorization commits a new grant', async () => {
  const tokens = await startMockOAuthTokenServer();
  try {
    await withManagement(async (manage, registration) => {
      const saved = await manage({
        action: 'save_config',
        config: {
          ...connectionConfig,
          auth: {
            mode: 'oauth',
            authorizeUrl: `${tokens.base}/authorize`,
            tokenUrl: `${tokens.base}/token`,
          },
        },
      });
      const scopeA = saved.body.authScopeId;

      const flow = await registration.authorization.begin(context, new AbortController().signal);
      const authorizeUrl = new URL(flow.authorizationUrl);
      const callback = new URL(authorizeUrl.searchParams.get('redirect_uri'));
      callback.searchParams.set('code', 'code-1');
      callback.searchParams.set('state', authorizeUrl.searchParams.get('state'));
      const response = await fetch(callback);
      assert.equal(response.status, 200);

      // The replacement grant is committed, so the next poll starts a quiet baseline.
      assert.equal(await registration.authorization.status(context, flow.flowId), 'ready');
      const replaced = await manage({ action: 'get_config' });
      assert.notEqual(replaced.body.authScopeId, scopeA);

      // A finished flow keeps reporting ready, so it must not rotate a second time.
      await registration.authorization.status(context, flow.flowId);
      const stable = await manage({ action: 'get_config' });
      assert.equal(stable.body.authScopeId, replaced.body.authScopeId);
    });
  } finally {
    await tokens.close();
  }
});

it('reports an owner reassignment that only changes stable owner keys', () => {
  const item = (ownerKeys) =>
    normalizeWorkItemRecord(
      { project_key: 'p1', work_item_id: 'w1', name: 'Issue', owner_keys: ownerKeys },
      'p1',
    );
  const baseline = diffSpaceSnapshots({
    checkpoint: emptyCheckpoint(),
    projectKey: 'p1',
    items: [item(['me', 'alice'])],
  });
  assert.equal(baseline.events.length, 0);

  // Both rows pass the owner filter, so only the identity can show the handover.
  const reassigned = diffSpaceSnapshots({
    checkpoint: baseline.nextCheckpoint,
    projectKey: 'p1',
    items: [item(['me', 'bob'])],
  });
  assert.equal(reassigned.events.length, 1);
  assert.deepEqual(reassigned.events[0].body.changes, ['owner_changed']);

  // Reordering the same identities is not a reassignment.
  const reordered = diffSpaceSnapshots({
    checkpoint: reassigned.nextCheckpoint,
    projectKey: 'p1',
    items: [item(['bob', 'me'])],
  });
  assert.equal(reordered.events.length, 0);
});

it('decides a keyed owner by its key and an unkeyed owner by its label', () => {
  const item = (owners) =>
    normalizeWorkItemRecord({ project_key: 'p1', work_item_id: 'w1', name: 'Issue', owners }, 'p1');
  const baseline = diffSpaceSnapshots({
    checkpoint: emptyCheckpoint(),
    projectKey: 'p1',
    items: [item([{ name: 'Bob', user_key: 'uk-bob' }])],
  });
  assert.equal(baseline.events.length, 0);

  // The identity decides a keyed owner, so renaming its display label is not a
  // reassignment. The snapshot still changed, so it is reported as an update.
  const renamed = diffSpaceSnapshots({
    checkpoint: baseline.nextCheckpoint,
    projectKey: 'p1',
    items: [item([{ name: 'Robert', user_key: 'uk-bob' }])],
  });
  assert.equal(renamed.events.length, 1);
  assert.deepEqual(renamed.events[0].body.changes, ['updated']);

  // An owner the record cannot identify is still an owner, so adding one is a
  // reassignment even though every known identity stayed the same.
  const unkeyed = diffSpaceSnapshots({
    checkpoint: renamed.nextCheckpoint,
    projectKey: 'p1',
    items: [item([{ name: 'Robert', user_key: 'uk-bob' }, { name: 'Alice' }])],
  });
  assert.equal(unkeyed.events.length, 1);
  assert.deepEqual(unkeyed.events[0].body.changes, ['owner_changed']);

  // A different identity is a reassignment even when the label stays the same.
  const replaced = diffSpaceSnapshots({
    checkpoint: unkeyed.nextCheckpoint,
    projectKey: 'p1',
    items: [item([{ name: 'Robert', user_key: 'uk-rob' }, { name: 'Alice' }])],
  });
  assert.equal(replaced.events.length, 1);
  assert.deepEqual(replaced.events[0].body.changes, ['owner_changed']);
});

it('still compares a checkpoint written before owner identities were paired', () => {
  const item = (owners) =>
    normalizeWorkItemRecord({ project_key: 'p1', work_item_id: 'w1', name: 'Issue', owners }, 'p1');
  const stored = item([{ name: 'Bob', user_key: 'uk-bob' }]);
  // An earlier version stored labels and keys without pairing them.
  const legacy = { ...stored, ownerIdentities: undefined };
  const checkpoint = {
    version: 1,
    initializedSpaces: { p1: true },
    snapshots: { 'p1:w1': legacy },
    generations: {},
  };

  assert.equal(
    diffSpaceSnapshots({
      checkpoint,
      projectKey: 'p1',
      items: [item([{ name: 'Bob', user_key: 'uk-bob' }])],
    }).events.length,
    0,
  );
  assert.deepEqual(
    diffSpaceSnapshots({
      checkpoint,
      projectKey: 'p1',
      items: [item([{ name: 'Bob', user_key: 'uk-rob' }])],
    }).events[0].body.changes,
    ['owner_changed'],
  );
});

it('gives a repeated unversioned transition a new occurrence ID that survives a replay', () => {
  const item = (status) =>
    normalizeWorkItemRecord({ project_key: 'p1', work_item_id: 'w1', name: 'Issue', status }, 'p1');
  const baseline = diffSpaceSnapshots({
    checkpoint: emptyCheckpoint(),
    projectKey: 'p1',
    items: [item('A')],
  });
  const firstB = diffSpaceSnapshots({
    checkpoint: baseline.nextCheckpoint,
    projectKey: 'p1',
    items: [item('B')],
  });
  const backToA = diffSpaceSnapshots({
    checkpoint: firstB.nextCheckpoint,
    projectKey: 'p1',
    items: [item('A')],
  });
  const secondB = diffSpaceSnapshots({
    checkpoint: backToA.nextCheckpoint,
    projectKey: 'p1',
    items: [item('B')],
  });
  assert.equal(firstB.events.length, 1);
  assert.equal(secondB.events.length, 1);
  // The same state must not reuse an ID EventService already stored.
  assert.notEqual(firstB.events[0].request_id, secondB.events[0].request_id);

  // Replaying the batch before the checkpoint commit recomputes the same ID.
  const replay = diffSpaceSnapshots({
    checkpoint: backToA.nextCheckpoint,
    projectKey: 'p1',
    items: [item('B')],
  });
  assert.equal(replay.events.length, 1);
  assert.equal(replay.events[0].request_id, secondB.events[0].request_id);
});
