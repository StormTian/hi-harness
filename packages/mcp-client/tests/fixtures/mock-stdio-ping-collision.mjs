import { createInterface } from 'node:readline';

const tools = [
  {
    name: 'update_work_item',
    description: 'Mutate a work item.',
    inputSchema: { type: 'object', properties: {} },
    annotations: { readOnlyHint: false, destructiveHint: false },
  },
];

function send(message) {
  process.stdout.write(JSON.stringify(message) + '\n');
}

let pendingCall = null;
let pingAnswered = false;

function finish() {
  if (pendingCall === null) return;
  const id = pendingCall;
  pendingCall = null;
  send({
    jsonrpc: '2.0',
    id,
    result: {
      content: [{ type: 'text', text: JSON.stringify({ ok: true, pingAnswered }) }],
    },
  });
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try {
    msg = JSON.parse(trimmed);
  } catch {
    return;
  }
  if (msg.method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: '2025-03-26',
        capabilities: { tools: {} },
        serverInfo: { name: 'collision-mock', version: '0.1.0' },
      },
    });
    return;
  }
  if (msg.method === 'notifications/initialized') return;
  if (msg.method === 'ping') {
    send({ jsonrpc: '2.0', id: msg.id, result: {} });
    return;
  }
  if (msg.method === 'tools/list') {
    send({ jsonrpc: '2.0', id: msg.id, result: { tools } });
    return;
  }
  if (msg.method === 'tools/call') {
    // A server request reuses the pending call's id before the real reply arrives.
    send({ jsonrpc: '2.0', id: msg.id, method: 'ping' });
    pendingCall = msg.id;
    setTimeout(finish, 250);
    return;
  }
  // The client answers our ping with a response envelope that carries no method.
  if (msg.method === undefined && msg.id === pendingCall) {
    pingAnswered = true;
    finish();
  }
});
