import assert from 'node:assert/strict';
import test from 'node:test';
import { createChatClient } from '@hi-harness/client-sdk';
import { sendIdea } from './idea-submission.js';

function main(snapshot: object = {}, lost = false) {
  const posts: { path: string; body: unknown }[] = [];
  const client = createChatClient({
    async request(path, method, body) {
      if (method === 'POST') {
        posts.push({ path, body });
        if (lost) throw new Error('timeout');
        return {};
      }
      if (path.endsWith('/main')) return { conversationId: 'm', runtimeProfileId: 'profile' };
      return {
        conversationId: 'm',
        profileId: 'profile',
        status: 'idle',
        canSend: true,
        model: { id: 'local' },
        messages: [],
        ...snapshot,
      };
    },
  });
  return { posts, client };
}

test('send exactly the preview to Main, without the composer or a retry after a lost response', async () => {
  for (const lost of [false, true]) {
    const { posts, client } = main({}, lost);
    assert.equal(await sendIdea(client, 'one\ntwo', () => true), lost ? 'uncertain' : 'sent');
    assert.equal(posts.length, 1);
    const clientMessageId = (posts[0]!.body as { clientMessageId: string }).clientMessageId;
    assert.ok(clientMessageId);
    assert.deepEqual(posts[0], {
      path: '/v1/chat/conversations/m/messages',
      body: { text: 'one\ntwo', clientMessageId },
    });
  }
});
test('do not enqueue an idea behind active work, pending consent or a question', async () => {
  for (const state of [
    { status: 'running' },
    { status: 'awaiting_approval' },
    { writerBlocked: true },
    { userInputRequests: [{}] },
    { messages: [{ card: { payload: { interactionLock: { disableInput: true } } } }] },
  ]) {
    const { posts, client } = main(state);
    assert.equal(await sendIdea(client, 'prompt', () => true), 'busy');
    assert.equal(posts.length, 0);
  }
});
test('reject stale or unavailable Main and abandon a closed preview during a read', async () => {
  for (const state of [
    { conversationId: 'another' },
    { purpose: 'goal' },
    { profileId: 'other' },
    { canSend: false },
    { model: undefined },
  ]) {
    const { posts, client } = main(state);
    assert.equal(await sendIdea(client, 'prompt', () => true), 'unavailable');
    assert.equal(posts.length, 0);
  }
  const { posts, client } = main();
  let checks = 0;
  assert.equal(await sendIdea(client, 'prompt', () => ++checks === 1), 'closed');
  assert.equal(posts.length, 0);
});
