import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readdir, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { testDirectory } from '../../../tests/support/test-directory.mjs';
import { sidechatHandoff } from '../dist/sidechat-handoff.js';

const context = { principalId: 'owner', delegationRef: 'delegate' };
const view = { conversationId: 'thread', title: 'Release', historySession: { cwd: '/work' } };
const source = { profileId: 'local', kind: 'codex' };
function render(messages, dir, actor = context) {
  const rows = messages.map((m, i) => ({ value: { seq: i + 1, role: 'user', ...m } }));
  return sidechatHandoff(
    {
      transaction: (_, read) =>
        read({
          async conversationRows(query) {
            if (query.kind === 'work') return [{ value: { origin: context } }];
            if (query.messageId) return [{ value: { seq: rows.length + 1 } }];
            return rows.slice(0, query.throughSeq).slice(-query.limit);
          },
        }),
    },
    actor,
    view,
    'current',
    source,
    dir,
  );
}

test('handoff keeps developer text, cleans terminal output and excludes hidden messages', async () => {
  const dir = await testDirectory('handoff-');
  const text =
    'a'.repeat(40) + ' 123e4567-e89b-12d3-a456-426614174000 https://example.org/' + 'b'.repeat(45);
  const prompt = await render(
    [
      { text: '\x1b[32m' + text + '\x1b[0m\x00\n\n\n\nend' },
      { role: 'assistant', text: '\x1b]0;hidden\x07done\x1b]8;;hidden\x1b\\ ````' },
      ...[
        { role: 'system' },
        { displayText: '' },
        { transcriptOnly: true },
        { cardResponse: {} },
        { userInputRequest: {} },
        { userInputReply: {} },
        { steering: { receipt: { status: 'rejected' } } },
      ].map((m) => ({ ...m, text: 'hidden' })),
      { text: 'accepted', steering: { receipt: { status: 'accepted' } } },
    ],
    dir,
  );
  assert.ok(
    prompt.includes(
      'Original runtime: local/codex\nSession: Release\nOriginal working directory: /work',
    ),
  );
  assert.ok(
    prompt.includes(
      '`````text\nUser: ' + text + '\n\nend\n\nAssistant: done ````\n\nUser: accepted\n`````',
    ),
  );
  assert.match(prompt, /Last user prompt: accepted\nLast assistant update: done/);
  assert.doesNotMatch(prompt, /hidden|\x1b|\x00|snapshot/);
  assert.deepEqual(await readdir(dir), []);
  for (const actor of [{ ...context, principalId: 'other' }, { principalId: 'owner' }])
    await assert.rejects(render([{ text }], dir, actor), { code: 'forbidden' });
});

test('handoff keeps the newest 36000 characters, protects surrogate pairs and snapshots omitted history', async () => {
  const dir = await testDirectory('handoff-');
  const exact = await render([{ text: 'x'.repeat(35994) }], dir);
  assert.doesNotMatch(exact, /snapshot/);
  assert.deepEqual(await readdir(dir), []);
  const messages = Array.from({ length: 130 }, (_, n) => ({ text: String(n) }));
  const body = '😀' + 'y'.repeat(35999);
  const prompt = await render([...messages, { role: 'assistant', text: body }], dir);
  const inline = prompt.split('```text\n')[1].split('\n```')[0];
  assert.equal(inline, 'y'.repeat(35999));
  assert.match(prompt, /snapshot \(complete\)/);
  const [file] = await readdir(dir);
  const path = join(dir, file);
  assert.ok(prompt.includes('```text\n' + path + '\n```'));
  assert.equal((await stat(path)).mode & 0o222, 0);
  const saved = await readFile(path, 'utf8');
  assert.ok(saved.startsWith('User: 0\n\nUser: 1\n'));
  assert.ok(saved.endsWith('User: 129\n\nAssistant: ' + body));
  assert.match(await render([{ text: 'x'.repeat(1000001) }], dir), /snapshot \(bounded excerpt\)/);
});
