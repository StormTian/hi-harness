import { createInterface } from 'node:readline';

const tools = [
  {
    name: 'list_work_items',
    title: 'List work items',
    description: 'Query Feishu Project work items in a space.',
    inputSchema: {
      type: 'object',
      properties: { projectKey: { type: 'string' } },
      required: ['projectKey'],
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'update_work_item',
    title: 'Update work item',
    description: 'Mutate a work item status or assignee.',
    inputSchema: {
      type: 'object',
      properties: { workItemId: { type: 'string' }, status: { type: 'string' } },
      required: ['workItemId'],
    },
    annotations: { readOnlyHint: false, destructiveHint: false },
  },
  {
    name: 'read_env_probe',
    description: 'Inspect injected MCP environment variables for test verification.',
    inputSchema: { type: 'object', properties: {} },
    annotations: { readOnlyHint: true },
  },
];

function send(message) {
  process.stdout.write(JSON.stringify(message) + '\n');
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let req;
  try {
    req = JSON.parse(trimmed);
  } catch {
    return;
  }
  if (req.id === undefined) return;
  if (req.method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id: req.id,
      result: {
        protocolVersion: '2025-03-26',
        capabilities: { tools: { listChanged: true } },
        serverInfo: { name: 'mock-stdio-mcp', version: '0.1.0' },
      },
    });
    return;
  }
  if (req.method === 'ping') {
    send({ jsonrpc: '2.0', id: req.id, result: {} });
    return;
  }
  if (req.method === 'tools/list') {
    send({ jsonrpc: '2.0', id: req.id, result: { tools } });
    return;
  }
  if (req.method === 'tools/call') {
    const { name, arguments: args = {} } = req.params ?? {};
    if (name === 'list_work_items') {
      send({
        jsonrpc: '2.0',
        id: req.id,
        result: {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                projectKey: args.projectKey,
                items: [{ id: 'wi-1', title: 'Implement MCP client' }],
              }),
            },
          ],
        },
      });
      return;
    }
    if (name === 'update_work_item') {
      if (args.workItemId === 'crash') {
        process.exit(1);
      }
      send({
        jsonrpc: '2.0',
        id: req.id,
        result: {
          structuredContent: { updated: true, workItemId: args.workItemId },
          content: [{ type: 'text', text: 'updated' }],
        },
      });
      return;
    }
    if (name === 'read_env_probe') {
      send({
        jsonrpc: '2.0',
        id: req.id,
        result: {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                secretToken: process.env.MCP_SECRET_TOKEN ?? null,
                publicFlag: process.env.MCP_PUBLIC_FLAG ?? null,
                leakedHostVar: process.env.HH_UNRELATED_HOST_SECRET ?? null,
              }),
            },
          ],
        },
      });
      return;
    }
    send({
      jsonrpc: '2.0',
      id: req.id,
      error: { code: -32601, message: `Unknown tool ${name}` },
    });
    return;
  }
  send({
    jsonrpc: '2.0',
    id: req.id,
    error: { code: -32601, message: `Unknown method ${req.method}` },
  });
});
