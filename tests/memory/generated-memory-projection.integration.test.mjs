import { cliFixture, cliName } from '../support/cli-fixture.mjs';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createMemoryService, parseMemoryConfiguration } from '../../packages/memory/dist/index.js';
import {
  createMemoryGenerationProjection,
  createMemoryService as createGenerationService,
} from '../../packages/memory/dist/generation.js';
import { openMemorySqlite } from '../support/memory-sqlite.mjs';

const context = {
  scope: { tenantId: 'local', accountId: 'generation-owner', agentId: 'default' },
  principalId: 'generation-owner',
  requestId: 'generation-to-store',
  traceId: 'generation-to-store',
};
const timestamp = '2025-11-09T16:30:00Z';

test('a failed generated-memory write is retried from storage and edits and deletes reach recall', async (t) => {
  const dataRoot = await mkdtemp(join(tmpdir(), 'hh-memory-projection-retry-'));
  const storage = await openMemorySqlite({ dataRoot });
  let memoryStore;
  t.after(async () => {
    await memoryStore?.close();
    await storage.close();
    await rm(dataRoot, { recursive: true, force: true });
  });
  memoryStore = await createMemoryService({
    storage: storage.memory,
    config: parseMemoryConfiguration({}, dataRoot, {}),
  });
  let attempts = 0;
  let modelCalls = 0;
  const model = {
    model: 'never-needed-for-manual-projection',
    contextWindow: 128_000,
    async generate() {
      modelCalls++;
      throw new Error('manual writes must not run the generator');
    },
  };
  const failingProjection = createMemoryGenerationProjection(storage, {
    ...memoryStore,
    async upsert(...args) {
      if (++attempts === 1) throw new Error('injected store failure');
      return memoryStore.upsert(...args);
    },
  });
  const initialGeneration = createGenerationService(storage, model, {
    recallProjection: failingProjection,
  });
  const input = {
    type: 'user',
    title: '部署时段',
    content: 'oldwindow2025',
    certainty: 'confirmed',
    applicability: 'workspace',
  };
  const operation = { operationId: 'test-manual-create' };
  const initial = await initialGeneration.create(context, input, operation);
  const memoryId = `generated:${initial.memoryId}`;
  assert.equal(attempts, 1);
  assert.equal(await memoryStore.get(context, memoryId), null);
  assert.equal(
    (await initialGeneration.search(context, { limit: 10 })).items[0].memoryId,
    initial.memoryId,
  );

  const projection = createMemoryGenerationProjection(storage, memoryStore);
  const generation = createGenerationService(storage, model, { recallProjection: projection });
  const replayed = await generation.create(context, input, operation);
  assert.equal(replayed.memoryId, initial.memoryId);
  assert.equal(replayed.revision, initial.revision);
  assert.equal((await generation.search(context, { limit: 10 })).total, 1);
  const recall = (query) => memoryStore.recall(context, { query, mode: 'keyword', rerank: false });
  assert.equal((await recall('oldwindow2025')).items[0]?.memoryId, memoryId);
  const updated = await generation.update(context, initial.memoryId, initial.revision, {
    content: 'newwindow2025',
  });
  assert.deepEqual((await recall('oldwindow2025')).items, []);
  assert.equal((await recall('newwindow2025')).items[0]?.content, 'newwindow2025');
  await generation.remove(context, initial.memoryId, updated.revision);
  assert.equal((await memoryStore.get(context, memoryId))?.status, 'deleted');
  assert.deepEqual((await recall('newwindow2025')).items, []);
  await assert.rejects(generation.create(context, input, operation), { code: 'conflict' });
  assert.equal(modelCalls, 0);
});

test('untrusted scopes cannot let project preferences into recall, even with missing scope or a false general classification', async (t) => {
  const dataRoot = await mkdtemp(join(tmpdir(), 'hh-profile-recall-authority-'));
  const storage = await openMemorySqlite({ dataRoot });
  const memoryStore = await createMemoryService({
    storage: storage.memory,
    config: parseMemoryConfiguration({}, dataRoot, {}),
  });
  t.after(async () => {
    await memoryStore.close();
    await storage.close();
    await rm(dataRoot, { recursive: true, force: true });
  });
  const text = '以后 Apollo 项目的周报按模块分组。';
  const source = {
    sourceId: 'message:source',
    conversationId: 'main',
    sourceTime: timestamp,
    receivedAt: timestamp,
    timezone: null,
    role: 'user',
    origin: 'session',
    text,
  };
  const claims = [
    ['wronggeneral', 'general'],
    ['nullscope', null],
    ['unboundscene', 'situational'],
  ];
  const quote = '以后所有任务先列风险。';
  const trusted = {
    ...source,
    sourceId: 'message:explicit',
    text: quote,
    preferenceEligible: true,
  };
  const model = {
    model: 'fixture',
    contextWindow: 128_000,
    async generate(_context, request) {
      if (request.adjudication)
        return {
          output: {
            decision: 'keep',
            importance: null,
            previousId: null,
            conflictMemoryIds: [],
            mergedExperience: null,
            reason: 'synthetic scope mismatch',
            profileEvidence: null,
            preference: request.sessions.some(({ sourceId }) => sourceId === trusted.sourceId)
              ? {
                  confidence: 'high',
                  scope: 'general',
                  label: null,
                  quote,
                  sourceIds: [trusted.sourceId],
                  counterEvidence: null,
                }
              : null,
          },
        };
      return {
        output: {
          memories: (request.sessions[0].sourceId === trusted.sourceId
            ? [['wronggeneral', 'general']]
            : claims
          ).map(([key, preferenceScope]) => ({
            key,
            type: 'user',
            title: key,
            content: '以后默认采用 ' + key + '。',
            certainty: 'confirmed',
            applicability: 'user',
            preferenceScope,
            originalTime: null,
            occurredAt: null,
            validFrom: null,
            validTo: null,
            uncertainty: null,
            evidence: [{ sourceId: request.sessions[0].sourceId, quote: request.sessions[0].text }],
          })),
          promote: ['wronggeneral'],
          conflicts: [],
          supersede: [],
        },
      };
    },
  };
  const projection = createMemoryGenerationProjection(storage, memoryStore);
  const userFile = join(dataRoot, 'USER.md');
  const memory = createGenerationService(storage, model, {
    userFile,
    recallProjection: projection,
  });
  await memory.generate(context, {
    environment: { now: timestamp, timezone: 'UTC', user: '', goals: [] },
    events: [],
    sessions: [{ conversationId: 'main', messages: [source] }],
  });
  assert.equal((await memory.search(context, { limit: 10 })).total, 3);
  const recall = (query) => memoryStore.recall(context, { query, mode: 'keyword', rerank: false });
  for (const [name] of claims) assert.deepEqual((await recall(name)).items, []);

  await memory.generate(context, {
    environment: { now: timestamp, timezone: 'UTC', user: '', goals: [] },
    events: [],
    sessions: [{ conversationId: 'main', messages: [trusted] }],
  });
  const after = await recall('先列风险');
  assert.equal(after.items.length, 1);
  assert.equal(after.items[0].content, quote);
});

test('one inferred preference is searchable without promotion, support updates it once, and direct forgetting clears both stores', async (t) => {
  const dataRoot = await mkdtemp(join(tmpdir(), 'hh-evidence-'));
  const storage = await openMemorySqlite({ dataRoot });
  const db = await createMemoryService({
    storage: storage.memory,
    config: parseMemoryConfiguration({}, dataRoot, {}),
  });
  t.after(async () => {
    await db.close();
    await storage.close();
    await rm(dataRoot, { recursive: true, force: true });
  });
  const projection = createMemoryGenerationProjection(storage, db);
  const content = 'readingpaperbacks';
  const model = {
    model: 'fixture',
    contextWindow: 128000,
    async generate(_ctx, r) {
      if (r.adjudication) {
        assert.ok(r.outputSchema.properties.preference.anyOf.some((t) => t.type === 'object'));
        assert.equal(r.outputSchema.properties.mergedExperience.type, 'null');
        const previous = r.adjudication.similar[0];
        return {
          output: {
            relation: previous ? 'support' : 'new',
            strength: 0.4,
            decision: 'keep',
            previousId: previous?.memoryId ?? null,
            conflictMemoryIds: [],
            mergedExperience: null,
            reason: 'direct',
            preference: null,
          },
        };
      }
      const source = r.sessions[0];
      return {
        output: {
          memories: source.text.startsWith('forget ')
            ? []
            : [
                {
                  key: 'p',
                  type: 'user',
                  title: content,
                  content,
                  certainty: 'inferred',
                  confidence: 0.55,
                  preferenceScope: 'situational',
                  applicability: 'user',
                  evidence: [{ sourceId: source.sourceId, quote: source.text }],
                  originalTime: null,
                  occurredAt: null,
                  validFrom: null,
                  validTo: null,
                  uncertainty: null,
                },
              ],
          supersede: [],
          conflicts: [],
          promote: [],
        },
      };
    },
  };
  const service = createGenerationService(storage, model, { recallProjection: projection });
  const ingest = (id, text) =>
    service.generate(context, {
      environment: { now: timestamp, timezone: 'UTC', goals: [], user: '' },
      events: [],
      sessions: [
        {
          conversationId: 'chat',
          messages: [
            {
              sourceId: id,
              text,
              sourceTime: timestamp,
              receivedAt: timestamp,
              timezone: null,
              role: 'user',
              origin: 'session',
              preferenceEligible: true,
            },
          ],
        },
      ],
    });
  const recall = async () =>
    (await db.recall(context, { mode: 'keyword', query: content, rerank: false, now: timestamp }))
      .items;
  await ingest('a', 'I chose paperbacks.');
  const [one] = await recall();
  assert.equal(one.type, 'user');
  assert.equal((await service.scopedPreferences(context, content)).length, 0);
  await ingest('b', 'I picked paperbacks again.');
  await ingest('c', 'I picked paperbacks again.');
  const [two] = await recall();
  assert.equal(two.memoryId, one.memoryId);
  const page = await service.search(context, { limit: 10 });
  assert.equal(page.total, 1);
  const expected = 0.55 + (1 - 0.55) * (0.4 * 0.55);
  assert.equal(page.items[0].confidence, expected);
  assert.ok(Math.abs(two.rankScore / one.rankScore - expected / 0.55) < 1e-8);
  await ingest('d', 'forget ' + content);
  assert.deepEqual(await recall(), []);
  assert.equal((await service.search(context, { limit: 10 })).total, 0);
});

test('resident USER.md memories are reported and excluded when deduplicating conversation recall, while non-resident entries remain recallable', async (t) => {
  const dataRoot = await mkdtemp(join(tmpdir(), 'hh-user-md-dedup-'));
  const storage = await openMemorySqlite({ dataRoot });
  const memoryStore = await createMemoryService({
    storage: storage.memory,
    config: parseMemoryConfiguration({}, dataRoot, {}),
  });
  t.after(async () => {
    await memoryStore.close();
    await storage.close();
    await rm(dataRoot, { recursive: true, force: true });
  });
  const projection = createMemoryGenerationProjection(storage, memoryStore);
  const userFile = join(dataRoot, 'USER.md');
  const model = {
    model: 'fixture',
    contextWindow: 128_000,
    async generate(_ctx, request) {
      const first = request.sessions[0];
      return {
        output: [
          {
            type: 'add',
            memory_type: 'user',
            title: '汇报风格',
            description: '写汇报时重点前置，短句干脆',
            content: '用户要求写汇报时重点放前面，使用短句，读起来干脆。',
            confidence: 0.9,
            check_scope: null,
            edit_target: null,
            global: true,
            target: [],
            occur_date: null,
            valid_to: null,
            update_time: '2025-11-09 16:30:00',
            evidence: [{ sourceId: first.sourceId, quote: first.text }],
          },
          {
            type: 'add',
            memory_type: 'observation',
            title: '灰度观察',
            description: '灰度集群写汇报样本正常',
            content: '灰度集群写汇报脚本的压测样本延迟正常。',
            confidence: 0.85,
            check_scope: null,
            edit_target: null,
            global: false,
            target: [],
            occur_date: null,
            valid_to: null,
            update_time: '2025-11-09 16:30:00',
            evidence: [{ sourceId: first.sourceId, quote: first.text }],
          },
        ],
      };
    },
  };
  const service = createGenerationService(storage, model, {
    userFile,
    recallProjection: projection,
  });
  await service.generate(context, {
    environment: { now: timestamp, timezone: 'UTC', user: '', goals: [] },
    events: [],
    sessions: [
      {
        conversationId: 'main',
        messages: [
          {
            sourceId: 'msg-style',
            conversationId: 'main',
            sourceTime: timestamp,
            receivedAt: timestamp,
            timezone: 'UTC',
            role: 'user',
            origin: 'session',
            preferenceEligible: true,
            text: '给我写汇报时，重点放前面，句子短一点，读起来要干脆。',
          },
        ],
      },
    ],
  });
  await projection.flush(context);

  const resident = await projection.residentMemorySnapshot(context);
  assert.equal(resident?.ids.length, 1);
  assert.ok(resident.ids[0].startsWith('generated:'));
  assert.ok(resident.managedBlock.startsWith('<!-- hh-memory:start -->'));
  assert.ok(resident.managedBlock.endsWith('<!-- hh-memory:end -->'));

  const recalled = await memoryStore.recall(context, {
    query: '写汇报',
    mode: 'keyword',
    rerank: false,
    topK: 5,
  });
  assert.equal(recalled.items.length, 2);

  // Explicit search / default filter still exposes resident USER.md memories.
  const allVisible = await projection.filterForConversation(context, recalled.items, {
    conversationId: 'main',
    goalId: null,
  });
  assert.equal(allVisible.length, 2);

  // Conversation automatic recall deduplicates resident USER.md memories while keeping non-resident ones.
  const deduped = await projection.filterForConversation(
    context,
    recalled.items,
    { conversationId: 'main', goalId: null },
    { excludeResidentUserProfile: true },
  );
  assert.equal(deduped.length, 1);
  assert.notEqual(deduped[0].memoryId, resident[0]);
  assert.match(deduped[0].content, /灰度集群/);

  const profile = await readFile(userFile, 'utf8');
  const entries = await service.profileEntries(context, profile);
  assert.equal(entries.length, 1);
  const [entry] = entries;
  assert.equal('generated:' + entry.memoryId, resident.ids[0]);
  assert.equal(entry.title, '汇报风格');
  assert.equal(entry.summary, '写汇报时重点前置，短句干脆');
  assert.deepEqual(
    await service.profileEntries(context, profile.replace('汇报风格', 'changed')),
    [],
  );
  const record = await service.get(context, entry.memoryId);
  const updated = await service.update(context, entry.memoryId, record.revision, {
    title: 'Report format',
    content: 'Start with the timeline.',
  });
  await service.flushProfileProjections(context);
  const revised = await readFile(userFile, 'utf8');
  assert.match(revised, /Start with the timeline/);
  assert.doesNotMatch(revised, /汇报风格/);
  assert.deepEqual(await service.profileEntries(context, profile), []);
  await service.remove(context, entry.memoryId, updated.revision);
  assert.doesNotMatch(await readFile(userFile, 'utf8'), /Start with the timeline/);
});
