import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createConversationService } from '../../packages/conversations/dist/index.js';
import { openSqliteStorage } from '../../plugins/storage/sqlite/dist/index.js';

import {
  createGoalToolService,
  createArtifactToolService,
} from '../../packages/tools/dist/index.js';
import {
  artifactItems,
  previewArtifactFile,
  verifyProgressMedia,
  resolveProgressMediaForOrigin,
} from '../../apps/runtime-service/dist/bootstrap/artifacts.js';

const alice = {
  scope: { tenantId: 'fixture', accountId: 'alice', agentId: 'default' },
  principalId: 'alice',
  requestId: 'test',
  traceId: 'test',
};
const rows = (storage, context = alice) =>
  storage.transaction(context, async (tx) =>
    (await tx.list('conversation-artifacts', { limit: 200 })).items.map((row) => row.value),
  );

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'hh-conversation-artifacts-'));
  const storage = await openSqliteStorage({ dataRoot: root });
  const conversations = createConversationService({
    previewArtifactFile,
    storage,
    runtimeProfileId: 'unused',
    authorizeDispatch: async () => undefined,
  });
  let closed = false;
  async function close() {
    if (closed) return;
    closed = true;
    await conversations.close();
    await storage.close();
  }
  t.after(async () => {
    await close();
    await rm(root, { recursive: true, force: true });
  });
  const conversation = await conversations.main(alice);
  return { root, storage, conversations, conversation, close };
}

test('artifact tool binds metadata to a trusted Run, atomically deduplicates calls and restores previews', async (t) => {
  const f = await fixture(t);
  const filename = join(f.root, 'report.md');
  await writeFile(filename, '# Report\n\nVerified result');
  const origin = {
    conversationId: f.conversation.conversationId,
    runId: 'run-1',
    artifactRoot: f.root,
  };
  const service = createArtifactToolService({
    present: (context, input, call) =>
      f.conversations.presentArtifacts(context, { artifacts: artifactItems(input) }, call),
  });
  const call = {
    name: 'present_artifacts',
    runId: 'sdk-session',
    callId: 'call-1',
    origin,
    input: {
      artifacts: [{ ref: filename, type: 'other', title: 'Report', description: 'Summary' }],
    },
  };
  const cursor = await f.conversations.syncCursor(alice);
  const [first, second] = await Promise.all([
    service.invoke(alice, call),
    service.invoke(alice, call),
  ]);
  assert.equal(first.isError, false);
  assert.deepEqual(first, second);
  assert.equal((await rows(f.storage)).length, 1);
  assert.notEqual(await f.conversations.syncCursor(alice), cursor);
  assert.equal(first.output.artifacts[0].type, 'doc');
  const id = first.output.artifacts[0].id;
  const other = await f.conversations.goal(alice, { goalId: 'other', title: 'Other' });
  await assert.rejects(
    f.conversations.previewArtifact(alice, other.conversationId, id),
    /not found/i,
  );
  const conflict = await service.invoke(alice, {
    ...call,
    input: { artifacts: [{ ...call.input.artifacts[0], title: 'Changed' }] },
  });
  assert.equal(conflict.output.error, 'conflict');
  assert.equal(
    (await service.invoke(alice, { ...call, origin: undefined })).output.error,
    'managed_run_required',
  );
  assert.equal(
    (await service.invoke(alice, { ...call, input: { ...call.input, conversationId: 'forged' } }))
      .output.error,
    'invalid_input',
  );
  await f.close();
  const storage = await openSqliteStorage({ dataRoot: f.root });
  const reopened = createConversationService({
    storage,
    runtimeProfileId: 'unused',
    authorizeDispatch: async () => {},
    previewArtifactFile,
  });
  try {
    assert.equal((await reopened.listArtifacts(alice, origin.conversationId))[0].id, id);
    const replay = await reopened.presentArtifacts(
      alice,
      { artifacts: artifactItems(call.input) },
      { origin, callId: call.callId },
    );
    assert.equal(replay[0].id, id);
    assert.equal(
      (await reopened.previewArtifact(alice, origin.conversationId, id)).kind,
      'markdown',
    );
  } finally {
    await reopened.close();
    await storage.close();
  }
});

async function reported(t, options = {}) {
  const f = await fixture(t);
  const { goalId, revision } = await f.storage.goals.create(alice.scope, {
    homeConversationId: f.conversation.conversationId,
    ownerPrincipalId: alice.principalId,
    title: 'Export',
    description: 'Release',
    kind: 'outcome',
  });
  const origin = {
    conversationId: f.conversation.conversationId,
    runId: 'report',
    artifactRoot: f.root,
  };
  let seq = 0;
  const invoke = (name, input) =>
    createGoalToolService(f.storage, {
      resolveProgressMedia: (...args) =>
        resolveProgressMediaForOrigin(...args, { conversations: f.conversations }),
      verifyProgressMedia: async (ctx, meta) => {
        await verifyProgressMedia(ctx, meta, f.conversations);
        await options.afterVerify?.();
      },
    }).invoke(alice, { name, input, origin, runId: origin.runId, callId: String(++seq) });
  const publish = (attachments, cover) =>
    invoke('goals_publish_progress', {
      goalId,
      kind: 'update',
      summary: 'Delivered',
      attachments,
      ...(cover && { cover }),
    });
  const finish = () =>
    invoke('goals_edit', { goalId, expectedRevision: revision, patch: { state: 'achieved' } });
  const state = async () => (await f.storage.goals.get(alice.scope, goalId)).state;
  return { ...f, origin, publish, finish, state, goalId };
}

test('a same-size rewrite or a missing file blocks completion until the actual report is restored', async (t) => {
  const f = await reported(t);
  const file = join(f.root, 'release.csv');
  const backup = join(f.root, 'manifest.md');
  await writeFile(file, 'signed=1');
  await writeFile(backup, 'release');
  const sent = await f.publish([{ path: file }, { path: backup }]);
  assert.equal(sent.isError, false, JSON.stringify(sent.output));
  await writeFile(file, 'signed=0');
  const changed = await f.finish();
  assert.equal(changed.isError, true);
  assert.equal(await f.state(), 'active');
  assert.ok(!JSON.stringify(changed.output).includes(f.root));
  await writeFile(file, 'signed=1');
  await rm(backup);
  assert.equal((await f.finish()).isError, true);
  assert.equal(await f.state(), 'active');
  await writeFile(backup, 'release');
  assert.equal((await f.finish()).isError, false);
  assert.equal(await f.state(), 'achieved');
});

test('registered artifacts and image covers are checked by content, not by path or size', async (t) => {
  const f = await reported(t);
  const path = join(f.root, 'file.txt');
  const cover = join(f.root, 'report.png');
  const bytes = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=',
    'base64',
  );
  await writeFile(path, 'original');
  await writeFile(cover, bytes);
  const artifacts = await f.conversations.presentArtifacts(
    alice,
    {
      artifacts: artifactItems({
        artifacts: [{ ref: path, type: 'doc', title: 'Published', description: 'report' }],
      }),
    },
    { origin: f.origin, callId: 'first' },
  );
  const result = await f.publish([{ artifactId: artifacts[0].id }], { path: cover });
  assert.equal(result.isError, false, JSON.stringify(result.output));
  await writeFile(path, 'replaced');
  assert.equal((await f.finish()).isError, true);
  await writeFile(path, 'original');
  await writeFile(cover, Buffer.alloc(bytes.length));
  assert.equal((await f.finish()).isError, true);
  await writeFile(cover, bytes);
  assert.equal((await f.finish()).isError, false);
});

test('a newer report during verification cannot inherit acceptance from the earlier files', async (t) => {
  let replaced = false;
  const f = await reported(t, {
    afterVerify: async () => {
      if (replaced) return;
      replaced = true;
      assert.equal((await f.publish([{ path: 'next.txt' }])).isError, false);
    },
  });
  await writeFile(join(f.root, 'first.txt'), 'first');
  await writeFile(join(f.root, 'next.txt'), 'next');
  assert.equal((await f.publish([{ path: 'first.txt' }])).isError, false);
  assert.equal((await f.finish()).output.error, 'conflict');
  assert.equal(await f.state(), 'active');
  assert.equal((await f.finish()).isError, false);
});

test('file verification rejects missing authority, missing fingerprints and a missing verifier', async (t) => {
  const f = await reported(t);
  const filename = join(f.root, 'private.txt');
  await writeFile(filename, 'host-only');
  const sent = await f.publish([{ path: filename }]);
  const { meta } = await f.storage.goalProgress.getById(
    alice.scope,
    alice.principalId,
    sent.output.progress.progressId,
  );
  assert.match(meta.attachments[0].sha256, /^[a-f0-9]{64}$/);
  await assert.rejects(
    verifyProgressMedia({ ...alice, principalId: 'other' }, meta, f.conversations),
  );
  const old = structuredClone(meta);
  delete old.attachments[0].sha256;
  await assert.rejects(verifyProgressMedia(alice, old, f.conversations), {
    code: 'invalid_request',
  });
  const reply = await createGoalToolService(f.storage).invoke(alice, {
    name: 'goals_edit',
    runId: 'run',
    callId: 'no-verifier',
    input: { goalId: f.goalId, expectedRevision: 1, patch: { state: 'achieved' } },
  });
  assert.equal(reply.output.error, 'invalid_transition');
  assert.equal(await f.state(), 'active');
});

test('linked reports do not require local file access or an external fetch', async (t) => {
  const f = await reported(t);
  const [item] = await f.conversations.presentArtifacts(
    alice,
    {
      artifacts: artifactItems({
        artifacts: [
          {
            ref: 'https://example.invalid/release',
            title: 'Public notes',
            type: 'webpage',
            description: 'External reference',
          },
        ],
      }),
    },
    { origin: f.origin, callId: 'external' },
  );
  assert.equal((await f.publish([{ artifactId: item.id }])).isError, false);
  assert.equal((await f.finish()).isError, false);
});
