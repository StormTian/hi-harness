import assert from 'node:assert/strict';
import test from 'node:test';
import { createChatClient } from '../dist/index.js';

test('item pages select one state before pagination and preserve unfinished group queries', async () => {
  const pages = [];
  const client = createChatClient({
    async request(path) {
      pages.push(path);
      return { items: [] };
    },
  });
  await client.allTasks(undefined, 20, 'needs_me', { state: 'awaiting_confirmation' });
  await client.allTasks('a/b', 20, 'needs_me', { state: 'open' });
  await client.allTasks(undefined, 20, 'agent', 'open');
  assert.deepEqual(pages, [
    '/v1/tasks?limit=20&view=needs_me&state=awaiting_confirmation',
    '/v1/tasks?limit=20&view=needs_me&state=open&cursor=a%2Fb',
    '/v1/tasks?limit=20&worker=agent&section=unfinished',
  ]);
});
