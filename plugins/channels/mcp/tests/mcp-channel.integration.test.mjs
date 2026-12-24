import assert from 'node:assert/strict';
import { chmod, mkdtemp, readdir, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { ChannelError } from '@hi-harness/contracts';
import { channelPlugin, manifest } from '../dist/index.js';

const MOCK_STDIO_SCRIPT = fileURLToPath(
  new URL('../../../../packages/mcp-client/tests/fixtures/mock-stdio-mcp.mjs', import.meta.url),
);

const context = {
  scope: { tenantId: 't1', accountId: 'a1', agentId: 'pa1' },
  principalId: 'user-1',
};

async function startMockRemoteMcp() {
  const server = createServer(async (req, res) => {
    if (req.method === 'DELETE') {
      res.writeHead(204).end();
      return;
    }
    if (req.headers.authorization !== 'Bearer remote-secret') {
      res.writeHead(401).end();
      return;
    }
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const msg = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (msg.method === 'initialize') {
      res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 'r-1' });
      res.end(
        JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            protocolVersion: '2025-03-26',
            capabilities: { tools: {} },
            serverInfo: { name: 'remote-mcp', version: '1.0.0' },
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
                name: 'get_project_item',
                description: 'Fetch project item details.',
                inputSchema: {
                  type: 'object',
                  properties: { id: { type: 'string' } },
                  required: ['id'],
                },
                annotations: { readOnlyHint: true },
              },
              {
                name: 'delete_project_item',
                description: 'Delete a project item.',
                inputSchema: {
                  type: 'object',
                  properties: { id: { type: 'string' } },
                  required: ['id'],
                },
                annotations: { destructiveHint: true },
              },
            ],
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
                text: JSON.stringify({ tool: msg.params.name, id: msg.params.arguments.id }),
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
    url: `http://127.0.0.1:${server.address().port}/mcp`,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

describe('@hi-harness/channel-mcp', () => {
  it('supports Streamable HTTP configuration, secret masking, discovery, and write gating', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'hh-mcp-channel-'));
    const remote = await startMockRemoteMcp();
    const deployment = await channelPlugin.configure(undefined, {
      baseDirectory: dir,
      dataDirectory: dir,
      request: context,
    });
    const controller = new AbortController();

    try {
      const apps = await deployment.applications(context, { search: 'mcp' });
      assert.equal(apps.applications.length, 1);
      assert.equal(apps.applications[0].applicationId, manifest.id);

      const registration = deployment.bind(context, manifest.id, 'conn-remote');
      const adapter = await registration.plugin.create({
        request: context,
        signal: controller.signal,
        config: {},
        publish: async () => ({ eventId: 'e1', status: 'persisted' }),
        publishBatch: async () => [],
        loadCheckpoint: async () => null,
        saveCheckpoint: async () => {},
      });

      // A named record with no transport cannot be reported as ready.
      await assert.rejects(
        () =>
          adapter.start({
            connectionId: 'conn-remote',
            pluginId: manifest.id,
            state: 'connecting',
          }),
        { code: 'invalid_input' },
      );
      assert.deepEqual(await adapter.discover({ kind: 'tools' }), { items: [] });

      // Test connection via managementHttp before saving.
      const tested = await registration.managementHttp.handle({
        context,
        query: {},
        body: {
          action: 'test_connection',
          config: {
            transport: { type: 'streamable-http', url: remote.url },
            auth: { mode: 'bearer' },
            allowWriteTools: false,
          },
          secrets: { bearerToken: 'remote-secret' },
        },
      });
      assert.equal(tested.status, 200);
      assert.equal(tested.body.ok, true);
      assert.equal(tested.body.toolCount, 2);

      // Save config + secret; live adapter connects immediately and masks secrets.
      const saved = await registration.managementHttp.handle({
        context,
        query: {},
        body: {
          action: 'save_config',
          config: {
            transport: { type: 'streamable-http', url: remote.url },
            auth: { mode: 'bearer' },
            allowWriteTools: false,
          },
          secrets: { bearerToken: 'remote-secret' },
        },
      });
      assert.equal(saved.status, 200);
      assert.equal(saved.body.connected, true);
      assert.equal(saved.body.secrets.hasBearerToken, true);
      assert.equal(JSON.stringify(saved.body).includes('remote-secret'), false);

      // Discovery shows read tool only while allowWriteTools is false.
      const discovered = await adapter.discover({ kind: 'tools' });
      assert.deepEqual(
        discovered.items.map((item) => item.id),
        ['get_project_item'],
      );

      // Read execution succeeds; write execution is denied.
      const readRes = await adapter.invokeTool('get_project_item', { id: 'item-9' });
      assert.deepEqual(readRes, { tool: 'get_project_item', id: 'item-9' });

      await assert.rejects(
        () => adapter.invokeTool('delete_project_item', { id: 'item-9' }),
        (error) => error instanceof ChannelError && error.code === 'insufficient_scope',
      );

      await adapter.stop('conn-remote');
    } finally {
      controller.abort();
      await deployment.close();
      await remote.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('supports local Stdio MCP servers with injected secret environment variables', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'hh-mcp-stdio-'));
    const deployment = await channelPlugin.configure(undefined, {
      baseDirectory: dir,
      dataDirectory: dir,
      request: context,
    });
    const controller = new AbortController();

    try {
      const registration = deployment.bind(context, manifest.id, 'conn-stdio');
      await registration.managementHttp.handle({
        context,
        query: {},
        body: {
          action: 'save_config',
          config: {
            transport: {
              type: 'stdio',
              command: process.execPath,
              args: [MOCK_STDIO_SCRIPT],
              env: { MCP_PUBLIC_FLAG: 'enabled' },
            },
            auth: { mode: 'none' },
            allowWriteTools: true,
          },
          secrets: { secretEnv: { MCP_SECRET_TOKEN: 'stdio-secret-42' } },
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
        connectionId: 'conn-stdio',
        pluginId: manifest.id,
        state: 'connecting',
      });
      const probe = await adapter.invokeTool('read_env_probe', {});
      assert.deepEqual(probe, {
        secretToken: 'stdio-secret-42',
        publicFlag: 'enabled',
        leakedHostVar: null,
      });
      await registration.managementHttp.handle({
        context,
        query: {},
        body: { action: 'clear_secrets' },
      });
      await assert.rejects(() => adapter.invokeTool('read_env_probe', {}), {
        code: 'not_connected',
      });
      await adapter.stop('conn-stdio');
    } finally {
      controller.abort();
      await deployment.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('keeps unrelated credentials when editing secret headers on the same target', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'hh-mcp-headers-'));
    const deployment = await channelPlugin.configure(undefined, {
      baseDirectory: dir,
      dataDirectory: dir,
      request: context,
    });
    const registration = deployment.bind(context, manifest.id, 'conn-headers');
    const manage = (body) => registration.managementHttp.handle({ context, query: {}, body });
    const transport = { type: 'streamable-http', url: 'https://mcp.example.com/mcp' };

    try {
      const first = await manage({
        action: 'save_config',
        config: {
          transport,
          auth: { mode: 'headers', secretHeaderNames: ['X-Token', 'X-Org'] },
          allowWriteTools: false,
        },
        secrets: { secretHeaders: { 'X-Token': 'token-1', 'X-Org': 'org-1' } },
      });
      assert.equal(first.status, 200);
      assert.deepEqual(first.body.secrets.secretHeaderNames, ['X-Org', 'X-Token']);

      // Adding a header on the same endpoint must not discard the stored ones.
      const added = await manage({
        action: 'save_config',
        config: {
          transport,
          auth: { mode: 'headers', secretHeaderNames: ['X-Token', 'X-Org', 'X-Extra'] },
          allowWriteTools: false,
        },
        secrets: { secretHeaders: { 'X-Extra': 'extra-1' } },
      });
      assert.deepEqual(added.body.secrets.secretHeaderNames, ['X-Extra', 'X-Org', 'X-Token']);

      // An empty value deletes that header and drops it from the required list.
      const removed = await manage({
        action: 'save_config',
        config: {
          transport,
          auth: { mode: 'headers', secretHeaderNames: ['X-Token', 'X-Extra'] },
          allowWriteTools: false,
        },
        secrets: { secretHeaders: { 'X-Org': '' } },
      });
      assert.deepEqual(removed.body.secrets.secretHeaderNames, ['X-Extra', 'X-Token']);
      assert.deepEqual(removed.body.auth.secretHeaderNames, ['X-Token', 'X-Extra']);

      // A required header without a stored value is rejected instead of saved.
      await assert.rejects(
        () =>
          manage({
            action: 'save_config',
            config: {
              transport,
              auth: { mode: 'headers', secretHeaderNames: ['X-Token', 'X-Missing'] },
              allowWriteTools: false,
            },
          }),
        (error) => error instanceof ChannelError && error.code === 'invalid_input',
      );
      const unchanged = await manage({ action: 'get_config' });
      assert.deepEqual(unchanged.body.auth.secretHeaderNames, ['X-Token', 'X-Extra']);
      assert.deepEqual(unchanged.body.secrets.secretHeaderNames, ['X-Extra', 'X-Token']);

      // Changing the endpoint still resets the stored credentials.
      const moved = await manage({
        action: 'save_config',
        config: {
          transport: { type: 'streamable-http', url: 'https://other.example.com/mcp' },
          auth: { mode: 'headers', secretHeaderNames: ['X-Token'] },
          allowWriteTools: false,
        },
        secrets: { secretHeaders: { 'X-Token': 'token-2' } },
      });
      assert.deepEqual(moved.body.secrets.secretHeaderNames, ['X-Token']);
    } finally {
      await deployment.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('reconnects once and stores the saved settings after a successful save', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'hh-mcp-save-once-'));
    const deployment = await channelPlugin.configure(undefined, {
      baseDirectory: dir,
      dataDirectory: dir,
      request: context,
    });
    const controller = new AbortController();

    try {
      const registration = deployment.bind(context, manifest.id, 'conn-save-once');
      const manage = (body, control) =>
        registration.managementHttp.handle({ context, query: {}, body }, control);
      const transport = { type: 'stdio', command: process.execPath, args: [MOCK_STDIO_SCRIPT] };

      await manage({
        action: 'save_config',
        config: { transport, auth: { mode: 'none' }, allowWriteTools: false },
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
        connectionId: 'conn-save-once',
        pluginId: manifest.id,
        state: 'connecting',
      });

      // A save that updates a secret must persist once and reconnect once. The
      // control counts the reconnect, because a second config write after the
      // secrets would leave the connection stopped when that write fails.
      const calls = [];
      const control = {
        async disconnect() {
          calls.push('disconnect');
        },
        async connect() {
          calls.push('connect');
        },
      };
      const saved = await manage(
        {
          action: 'save_config',
          config: { transport, auth: { mode: 'bearer' }, allowWriteTools: true },
          secrets: { bearerToken: 'token-1' },
        },
        control,
      );

      assert.equal(saved.status, 200);
      assert.deepEqual(calls, ['disconnect', 'connect']);
      assert.equal(saved.body.connected, true);

      const after = await manage({ action: 'get_config' });
      assert.deepEqual(after.body.transport, transport);
      assert.equal(after.body.auth.mode, 'bearer');
      assert.equal(after.body.allowWriteTools, true);
      assert.equal(after.body.secrets.hasBearerToken, true);

      await adapter.stop('conn-save-once');
    } finally {
      controller.abort();
      await deployment.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('leaves the connection stopped when the config write fails', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'hh-mcp-write-fail-'));
    const deployment = await channelPlugin.configure(undefined, {
      baseDirectory: dir,
      dataDirectory: dir,
      request: context,
    });

    try {
      const registration = deployment.bind(context, manifest.id, 'conn-write-fail');
      const manage = (body, control) =>
        registration.managementHttp.handle({ context, query: {}, body }, control);
      const transport = { type: 'stdio', command: process.execPath, args: [MOCK_STDIO_SCRIPT] };

      await manage({
        action: 'save_config',
        config: { transport, auth: { mode: 'bearer' }, allowWriteTools: false },
        secrets: { bearerToken: 'token-1' },
      });

      // A read-only config directory makes the config write fail while the
      // secrets bundle stays writable.
      const mcpRoot = join(dir, 'channels', 'mcp');
      const [ownerDir] = (await readdir(mcpRoot, { withFileTypes: true }))
        .filter((entry) => entry.isDirectory())
        .map((entry) => join(mcpRoot, entry.name));
      await chmod(ownerDir, 0o500);
      const calls = [];
      const control = {
        async disconnect() {
          calls.push('disconnect');
        },
        async connect() {
          calls.push('connect');
        },
      };
      await assert.rejects(() =>
        manage(
          {
            action: 'save_config',
            config: { transport, auth: { mode: 'bearer' }, allowWriteTools: true },
            secrets: { bearerToken: 'token-2' },
          },
          control,
        ),
      );
      assert.deepEqual(calls, ['disconnect'], 'a failed write must not reconnect');
      await chmod(ownerDir, 0o700);
    } finally {
      await deployment.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('rejects an invalid header edit without touching the config, secrets or connection', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'hh-mcp-reject-'));
    const deployment = await channelPlugin.configure(undefined, {
      baseDirectory: dir,
      dataDirectory: dir,
      request: context,
    });
    const controller = new AbortController();

    try {
      const registration = deployment.bind(context, manifest.id, 'conn-reject');
      const manage = (body) => registration.managementHttp.handle({ context, query: {}, body });
      const transport = { type: 'stdio', command: process.execPath, args: [MOCK_STDIO_SCRIPT] };

      await manage({
        action: 'save_config',
        config: {
          transport,
          auth: { mode: 'headers', secretHeaderNames: ['X-Token'] },
          allowWriteTools: false,
        },
        secrets: { secretHeaders: { 'X-Token': 'token-1' } },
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
        connectionId: 'conn-reject',
        pluginId: manifest.id,
        state: 'connecting',
      });
      const before = await manage({ action: 'get_config' });
      assert.equal(before.body.connected, true);

      // Changing the endpoint resets the stored bundle, and this edit requires a
      // header the patch does not provide.
      await assert.rejects(
        () =>
          manage({
            action: 'save_config',
            config: {
              transport: { ...transport, args: [MOCK_STDIO_SCRIPT, '--other'] },
              auth: { mode: 'headers', secretHeaderNames: ['X-Token', 'X-Missing'] },
              allowWriteTools: false,
            },
          }),
        (error) => error instanceof ChannelError && error.code === 'invalid_input',
      );

      const after = await manage({ action: 'get_config' });
      assert.deepEqual(after.body.transport, before.body.transport);
      assert.deepEqual(after.body.auth, before.body.auth);
      assert.deepEqual(after.body.secrets, before.body.secrets);
      assert.equal(after.body.connected, true);

      // The working connection is still usable.
      const probe = await adapter.invokeTool('read_env_probe', {});
      assert.equal(typeof probe, 'object');

      await adapter.stop('conn-reject');
    } finally {
      controller.abort();
      await deployment.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
