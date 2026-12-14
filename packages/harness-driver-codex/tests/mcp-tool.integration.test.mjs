import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Rpc } from '../dist/adapters/rpc.js';

test(
  'Codex MCP uses native callId/threadId, validates input, deduplicates and hides rejected callbacks',
  { timeout: 10000 },
  async () => {
    const moduleURL = import.meta.resolve('@hi-harness/harness-driver-codex');
    const rpc = new Rpc(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `
    import {createCodexPlugin} from ${JSON.stringify(moduleURL)};
    let count=0;
    const plugin=createCodexPlugin({ extension: {id:'probe',version:'1',tools:[{
      name:'probe',description:'probe',
      inputSchema:{type:'object',properties:{value:{type:'string'}},required:['value'],additionalProperties:false},
      execute:async(input,context)=>({input,context,count:++count})
    }]} });
    plugin.serveStdio();
  `,
      ],
      {},
      async () => null,
    );
    try {
      const initialized = await rpc.request('initialize', {
        protocolVersion: '2025-11-25',
        capabilities: {},
        clientInfo: { name: 'synthetic', version: '1' },
      });
      assert.equal(initialized.serverInfo.name, 'probe');
      rpc.notify('notifications/initialized');
      const catalog = await rpc.request('tools/list', {});
      assert.equal(catalog.tools[0].name, 'probe');
      const params = {
        name: 'probe',
        arguments: { value: 'ok' },
        _meta: { threadId: 'thread-native', callId: 'call-native' },
      };
      const first = await rpc.request('tools/call', params);
      assert.deepEqual(JSON.parse(first.content[0].text), {
        input: { value: 'ok' },
        context: { sessionId: 'thread-native', callId: 'call-native' },
        count: 1,
      });
      assert.deepEqual(await rpc.request('tools/call', params), first);
      assert.equal(
        (await rpc.request('tools/call', { ...params, arguments: { value: 'different' } })).isError,
        true,
      );
      assert.equal(
        (await rpc.request('tools/call', { name: 'probe', arguments: { value: 'ok' } })).isError,
        true,
      );
      assert.equal(
        (
          await rpc.request('tools/call', {
            ...params,
            arguments: { value: 7 },
            _meta: { threadId: 'thread-native', callId: 'invalid' },
          })
        ).isError,
        true,
      );
    } finally {
      await rpc.dispose();
    }
  },
);
