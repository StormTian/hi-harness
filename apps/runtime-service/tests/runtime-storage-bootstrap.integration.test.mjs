import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rename, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { identifyPrivatePath } from '@hi-harness/fs';
import { loadInstalledPlugins } from '@hi-harness/plugin-sdk';
import { openLegacyV1Fixture as openSqliteStorage } from '../../../tests/support/legacy-v1-fixture.mjs';
import { closeRuntimeStorage, openRuntimeStorage, startRuntimeService } from '../dist/index.js';
import { isRuntimeStartupMigrationProgress } from '../dist/launch/control.js';

const repoRoot = resolve(fileURLToPath(new URL('../../..', import.meta.url)));
const sqliteStoragePluginEntry = join(repoRoot, 'plugins/storage/sqlite/dist/index.js');
const localAgentPluginEntry = join(repoRoot, 'plugins/agent-definitions/local/dist/index.js');

async function createTestPluginCatalog(rootDir) {
  const catalogPath = join(rootDir, 'plugin-catalog.json');
  const catalog = {
    version: 1,
    plugins: [
      {
        manifest: {
          id: 'storage-sqlite',
          kind: 'storage',
          version: '0.1.0',
          contractVersion: 1,
          implementation: 'implemented',
          name: 'SQLite Storage',
          description:
            'SQLite v2 1+3N per-PA split storage backend with encapsulated offline migrator.',
        },
        module: sqliteStoragePluginEntry,
        export: 'sqliteStoragePlugin',
      },
      {
        manifest: {
          id: 'local',
          kind: 'agent-definition',
          version: '0.1.0',
          contractVersion: 1,
          implementation: 'implemented',
        },
        module: localAgentPluginEntry,
        export: 'localAgentDefinePlugin',
      },
    ],
  };
  await writeFile(catalogPath, JSON.stringify(catalog, null, 2) + '\n');
  return loadInstalledPlugins(catalogPath, (specifier) => import.meta.resolve(specifier));
}

function makeRequestContext(agentId = 'default') {
  return {
    scope: {
      tenantId: 'tenant-1',
      accountId: 'account-1',
      agentId,
    },
    principalId: 'account-1',
    requestId: 'req-1',
    traceId: 'trace-1',
  };
}

test('openRuntimeStorage cold start (init_empty), restart reopen (load_layout), and exclusive lock contention', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'hh-runtime-storage-cold-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const dataRoot = join(root, 'data');
  const installed = await createTestPluginCatalog(root);

  // 1. Cold start -> init_empty -> creates 1+3N v2 instance + db.json
  const first = await openRuntimeStorage({
    dataRoot,
    exclusive: true,
    installedPlugins: installed,
  });
  assert.equal(first.startup, 'initialized');
  assert.equal(first.schemaVersion, 2);

  const layoutRaw = JSON.parse(await readFile(join(dataRoot, 'db', 'db.json'), 'utf8'));
  assert.equal(layoutRaw.primaryStorageId, 'standard-sqlite-v2-001');
  assert.equal(layoutRaw.instances.length, 1);
  assert.equal(layoutRaw.instances[0].format, 'sqlite');
  assert.equal(layoutRaw.instances[0].formatVersion, 2);

  // Write a record + goal + memory document + usage observation through StorageManager
  const ctx = makeRequestContext();
  await first.storage.transaction(ctx, async (tx) => {
    await tx.put('notes', { id: 'note-1', expectedRevision: null, value: { text: 'hello v2' } });
  });
  const createdGoal = await first.storage.goals.create(ctx.scope, {
    ownerPrincipalId: ctx.principalId,
    title: 'Ship E8',
    description: 'Wire StorageManager bootstrap',
    kind: 'ongoing',
    homeConversationId: 'conv-1',
  });
  await first.storage.stats.usage.upsert(ctx, {
    id: 'obs-1',
    occurredAt: new Date().toISOString(),
    sequence: 1,
    scenario: 'conversation',
    sessionId: 'sess-1',
    title: 'Bootstrap test',
    model: 'test-model',
    provider: 'test-provider',
    source: 'user',
    usage: { inputTokens: 100, outputTokens: 50 },
  });

  // 2. Exclusive lock contention while first handle is open
  await assert.rejects(
    () =>
      openRuntimeStorage({
        dataRoot,
        exclusive: true,
        installedPlugins: installed,
      }),
    (error) => error instanceof Error && error.message === 'storage_in_use',
  );

  await closeRuntimeStorage(first);

  // Leave an abandoned .staging- directory to verify load_layout cleans it safely
  const abandonedStaging = join(
    dataRoot,
    'db',
    'instances',
    '.staging-standard-sqlite-v2-001-leftover',
  );
  await mkdir(abandonedStaging, { recursive: true });

  // 3. Restart reopen -> load_layout -> reads persisted data cleanly
  const reopened = await openRuntimeStorage({
    dataRoot,
    exclusive: true,
    installedPlugins: installed,
  });
  t.after(() => closeRuntimeStorage(reopened));

  assert.equal(reopened.startup, 'ready');
  await assert.rejects(() => stat(abandonedStaging), { code: 'ENOENT' });

  const loadedRecord = await reopened.storage.transaction(ctx, (tx) => tx.get('notes', 'note-1'));
  assert.deepEqual(loadedRecord?.value, { text: 'hello v2' });

  const loadedGoal = await reopened.storage.goals.get(ctx.scope, createdGoal.goalId);
  assert.equal(loadedGoal?.title, 'Ship E8');

  const totals = await reopened.storage.stats.usage.accountTotals(
    ctx,
    '2020-01-01T00:00:00.000Z',
    '2099-01-01T00:00:00.000Z',
  );
  assert.equal(totals.user.calls, 1);
  assert.equal(totals.user.totalTokens, 150);
});

test('openRuntimeStorage enforces legacyV1Policy fail-closed and migrates v1 -> v2 with progress phases', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'hh-runtime-storage-v1-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const dataRoot = join(root, 'data');
  const legacyDbPath = join(dataRoot, 'db', 'pa.sqlite');
  const installed = await createTestPluginCatalog(root);
  const ctx = makeRequestContext();

  // Seed a genuine legacy SQLite v1 pa.sqlite with records, goals, memory, usage, and prompt capture
  const legacy = await openSqliteStorage({
    dataRoot,
    databasePath: legacyDbPath,
    exclusive: true,
  });
  try {
    await legacy.transaction(ctx, async (tx) => {
      await tx.put('legacy-notes', {
        id: 'n-1',
        expectedRevision: null,
        value: { body: 'from v1' },
      });
    });
    await legacy.goals.create(ctx.scope, {
      ownerPrincipalId: ctx.principalId,
      title: 'Legacy Goal',
      description: 'Migrated from v1',
      kind: 'ongoing',
      homeConversationId: 'conv-legacy',
    });

    const memoryLegacy = { memory: legacy.memory.documents };
    await memoryLegacy.memory.upsert(ctx, {
      memoryId: 'mem-v1-1',
      operationId: 'op-mem-1',
      expectedRevision: null,
      requestHash: 'hash-req-1',
      contentHash: 'hash-content-1',
      document: {
        memoryId: 'mem-v1-1',
        type: 'fact',
        title: 'Migration fact',
        content: 'StorageManager migrated this memory document cleanly.',
        tags: ['migration'],
        source: { kind: 'conversation', occurredAt: '2026-01-01T00:00:00.000Z' },
      },
      chunks: [
        {
          chunkId: 'chunk-1',
          content: 'StorageManager migrated this memory document cleanly.',
          sourceSpan: { start: 0, end: 53 },
          headingPath: ['Migration fact'],
          searchText: 'StorageManager migrated this memory document cleanly',
          searchTitle: 'Migration fact',
        },
      ],
      keywordVersion: 'v1',
      vectorProfile: null,
      graphProfile: null,
      graphNotRequested: true,
    });

    const usageLegacy = legacy.stats.usage;
    await usageLegacy.upsert(ctx, {
      id: 'usage-v1-1',
      occurredAt: '2026-06-01T12:00:00.000Z',
      sequence: 1,
      scenario: 'conversation',
      sessionId: 'sess-v1',
      title: 'Legacy usage row',
      model: 'gpt-test',
      provider: 'openai',
      source: 'user',
      usage: { inputTokens: 200, outputTokens: 80 },
    });

    const promptsLegacy = legacy.stats.prompts;
    await promptsLegacy.settings(ctx, true);
    await promptsLegacy.record(
      ctx,
      'usage-v1-1',
      'model_request',
      () => ({ system: 'hello system prompt' }),
      new Date().toISOString(),
      'cap-v1-1',
    );
  } finally {
    await legacy.close();
  }

  // 1. Explicit legacyV1Policy: 'fail' must fail closed without creating db.json
  await assert.rejects(
    () =>
      openRuntimeStorage({
        dataRoot,
        databasePath: legacyDbPath,
        exclusive: true,
        legacyV1Policy: 'fail',
        installedPlugins: installed,
      }),
    (error) => error instanceof Error && error.message === 'storage_legacy_v1_policy_required',
  );
  await assert.rejects(() => stat(join(dataRoot, 'db', 'db.json')), { code: 'ENOENT' });

  // 2. Omitted legacyV1Policy defaults to 'migrate' and runs offline v1 -> v2 migration with progress phases.
  // Without a sqlite@1 plugin, standard-sqlite-v1-001 is registered directly in 'retired' state (no dual-write, 72h file retention).
  let currentMs = Date.parse('2026-12-06T00:00:00.000Z');
  const HOUR_MS = 60 * 60 * 1000;
  const progressEvents = [];
  const migrated = await openRuntimeStorage({
    dataRoot,
    databasePath: legacyDbPath,
    exclusive: true,
    retirementReconcileIntervalMs: 0,
    installedPlugins: installed,
    nowMs: () => currentMs,
    now: () => new Date(currentMs).toISOString(),
    reportStartupMigration: (progress) => {
      assert.equal(isRuntimeStartupMigrationProgress(progress), true);
      progressEvents.push(progress);
    },
  });
  t.after(() => closeRuntimeStorage(migrated));

  assert.equal(migrated.startup, 'migrated');
  const publicV1 = migrated.storage.topology.getInstance('standard-sqlite-v1-001');
  assert.equal(publicV1?.state, 'retired');
  assert.equal(publicV1?.retainHours, 72);
  assert.equal(publicV1?.cleanupAt, currentMs + 72 * HOUR_MS);
  assert.equal(publicV1?.cleanupProof?.kind, 'file');
  assert.equal(migrated.storage.peerQueue.hasPeer('standard-sqlite-v1-001'), false);
  const publicListed = await migrated.controller.execute({ action: 'list' });
  const publicV1View = publicListed.snapshot.instances.find(
    (item) => item.id === 'standard-sqlite-v1-001',
  );
  assert.equal(publicV1View?.actions.includes('requestPrimary'), false);
  assert.equal(publicV1View?.actions.includes('updateSchedule'), true);
  const seenPhases = new Set(progressEvents.map((item) => item.phase));
  assert.ok(seenPhases.has('schema'), 'expected schema progress phase');
  assert.ok(seenPhases.has('copy'), 'expected copy progress phase');
  assert.ok(seenPhases.has('check'), 'expected check progress phase');
  assert.ok(seenPhases.has('verify'), 'expected verify progress phase');

  // Verify post-migration reads through StorageManager (records, goals, memory, stats)
  const migratedNote = await migrated.storage.transaction(ctx, (tx) =>
    tx.get('legacy-notes', 'n-1'),
  );
  assert.deepEqual(migratedNote?.value, { body: 'from v1' });

  const migratedGoals = await migrated.storage.goals.list(ctx.scope, { limit: 10 });
  assert.equal(migratedGoals.items.length, 1);
  assert.equal(migratedGoals.items[0].title, 'Legacy Goal');

  const migratedMemory = await migrated.storage.memory.documents.get(ctx.scope, 'mem-v1-1');
  assert.equal(migratedMemory?.memoryId, 'mem-v1-1');
  assert.equal(migratedMemory?.status, 'active');

  const migratedTotals = await migrated.storage.stats.usage.accountTotals(
    ctx,
    '2026-01-01T00:00:00.000Z',
    '2027-01-01T00:00:00.000Z',
  );
  assert.equal(migratedTotals.user.calls, 1);
  assert.equal(migratedTotals.user.totalTokens, 280);

  const migratedPrompt = await migrated.storage.stats.prompts.prompt(ctx, 'cap-v1-1');
  assert.equal(migratedPrompt.content.system, 'hello system prompt');
});

test('startRuntimeService mounts StorageManager and hostStorage control plane over /_hh/runtime/storage-instances', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'hh-runtime-service-storage-ctrl-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const dataRoot = join(root, 'data');
  const installed = await createTestPluginCatalog(root);
  const controlToken = randomBytes(32).toString('hex');
  const accountToken = 'test-account-token-1234567890';

  const service = await startRuntimeService(
    {
      eventMaxAgeSeconds: 300,
      gateway: {
        host: '127.0.0.1',
        port: 0,
        allowedOrigins: [],
      },
      accounts: [
        {
          tenantId: 'default',
          accountId: 'local-user',
          token: accountToken,
        },
      ],
      logLevel: 'error',
      databasePath: join(dataRoot, 'db', 'pa.sqlite'),
      databasePathExplicit: false,
      storage: { dataRoot },
      debugExecution: false,
      agent: {
        provider: 'local',
        config: {},
        baseDirectory: root,
      },
      plugins: {},
      models: { providers: {} },
    },
    {
      installedPlugins: installed,
      storageControlToken: controlToken,
    },
  );
  t.after(() => service.stop());

  assert.equal(service.storage?.startup, 'initialized');
  assert.equal(service.storage?.schemaVersion, 2);

  // Unauthenticated request returns 404
  const unauthRes = await fetch(`${service.url}/_hh/runtime/storage-instances`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'list' }),
  });
  assert.equal(unauthRes.status, 404);

  // Cross-origin request with Origin header returns 404 even with valid token
  const originRes = await fetch(`${service.url}/_hh/runtime/storage-instances`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${controlToken}`,
      Origin: 'http://127.0.0.1:4318',
    },
    body: JSON.stringify({ action: 'list' }),
  });
  assert.equal(originRes.status, 404);

  // Valid loopback host control plane list command succeeds
  const listRes = await fetch(`${service.url}/_hh/runtime/storage-instances`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${controlToken}`,
    },
    body: JSON.stringify({ action: 'list' }),
  });
  assert.equal(listRes.status, 200);
  const body = await listRes.json();
  assert.equal(body.snapshot.primaryStorageId, 'standard-sqlite-v2-001');
  assert.equal(body.snapshot.instances.length, 1);
  assert.equal(body.snapshot.instances[0].format, 'sqlite');
  assert.equal(body.snapshot.instances[0].formatVersion, 2);
  assert.equal(body.snapshot.instances[0].isPrimary, true);
  assert.ok(
    body.snapshot.formats.some((fmt) => fmt.format === 'sqlite' && fmt.formatVersion === 2),
  );

  // Create a second sqlite@2 instance via control plane, stop service, and verify offline v2->v2 provisioning + primary switch on reopen
  const createRes = await fetch(`${service.url}/_hh/runtime/storage-instances`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${controlToken}`,
    },
    body: JSON.stringify({
      action: 'create',
      operationId: 'op-create-v2-peer',
      expectedRevision: body.snapshot.configRevision,
      format: { format: 'sqlite', formatVersion: 2 },
      config: { rootDir: join(dataRoot, 'db', 'instances', 'secondary-v2') },
      makePrimary: true,
    }),
  });
  assert.equal(createRes.status, 200);
  const createdBody = await createRes.json();
  assert.equal(createdBody.restartRequired, true);
  const newInstanceId = createdBody.snapshot.pendingPrimaryStorageId;
  assert.ok(newInstanceId && newInstanceId !== 'standard-sqlite-v2-001');

  await service.stop();

  // Reopen storage: offline v2 -> v2 provisioning + offline primary switch should complete automatically
  const restarted = await openRuntimeStorage({
    dataRoot,
    exclusive: true,
    installedPlugins: installed,
  });
  t.after(() => closeRuntimeStorage(restarted));

  assert.equal(restarted.startup, 'migrated');
  assert.equal(restarted.storage.topology.getPrimaryId(), newInstanceId);
  const nextSnapshot = (await restarted.controller.execute({ action: 'list' })).snapshot;
  assert.equal(nextSnapshot.primaryStorageId, newInstanceId);
  assert.equal(nextSnapshot.pendingPrimaryStorageId, undefined);
  assert.equal(nextSnapshot.instances.find((item) => item.id === newInstanceId)?.state, 'active');

  const previousPrimaryId = 'standard-sqlite-v2-001';
  await restarted.controller.execute({
    action: 'requestPrimary',
    operationId: 'op-promote-legacy-layout-peer',
    expectedRevision: nextSnapshot.configRevision,
    targetId: previousPrimaryId,
    online: false,
  });
  await closeRuntimeStorage(restarted);

  const layoutPath = join(dataRoot, 'db', 'db.json');
  const layout = JSON.parse(await readFile(layoutPath, 'utf8'));
  const previousPrimary = layout.instances.find((item) => item.id === previousPrimaryId);
  const identity = await identifyPrivatePath(previousPrimary.cleanupProof.targetPath);
  previousPrimary.cleanupProof.fileKey = identity.fileKey;
  await writeFile(layoutPath, JSON.stringify(layout));

  const reopened = await openRuntimeStorage({
    dataRoot,
    exclusive: true,
    installedPlugins: installed,
  });
  t.after(() => closeRuntimeStorage(reopened));
  assert.equal(reopened.storage.topology.getPrimaryId(), previousPrimaryId);
});

test('failed create provisioning stays non-needs_rebuild, never replaces unrelated non-empty dir, and retiring it leaves dir untouched', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'hh-runtime-storage-failed-create-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const dataRoot = join(root, 'data');
  const installed = await createTestPluginCatalog(root);
  const unrelatedDir = join(dataRoot, 'db', 'instances', 'unrelated-existing-dir');
  await mkdir(unrelatedDir, { recursive: true, mode: 0o700 });
  await writeFile(join(unrelatedDir, 'user-file.txt'), 'precious user data\n', { mode: 0o600 });

  const first = await openRuntimeStorage({
    dataRoot,
    exclusive: true,
    installedPlugins: installed,
  });
  const created = await first.controller.execute({
    action: 'create',
    operationId: 'op-create-nonempty',
    expectedRevision: first.storage.topology.configRevision,
    format: { format: 'sqlite', formatVersion: 2 },
    config: { rootDir: unrelatedDir },
    makePrimary: true,
  });
  const createdId = created.snapshot.pendingPrimaryStorageId;
  assert.ok(createdId);
  await closeRuntimeStorage(first);

  // Restart #1: initialize fails with storage_migration_target_not_empty, MUST stay provisioning (NEVER needs_rebuild)
  const second = await openRuntimeStorage({
    dataRoot,
    exclusive: true,
    installedPlugins: installed,
  });
  const failedRec = second.storage.topology.getInstance(createdId);
  assert.equal(failedRec?.state, 'provisioning');
  assert.equal(failedRec?.owned, false);
  assert.equal(failedRec?.cleanupProof, undefined);
  assert.match(failedRec?.error ?? '', /storage_migration_target_not_empty/);
  assert.equal(second.storage.topology.getPrimaryId(), 'standard-sqlite-v2-001');
  assert.equal(await readFile(join(unrelatedDir, 'user-file.txt'), 'utf8'), 'precious user data\n');
  await closeRuntimeStorage(second);

  // Restart #2: MUST NOT escalate to mode=replace on unrelatedDir!
  const third = await openRuntimeStorage({
    dataRoot,
    exclusive: true,
    installedPlugins: installed,
  });
  t.after(() => closeRuntimeStorage(third));
  assert.equal(third.storage.topology.getInstance(createdId)?.state, 'provisioning');
  assert.equal(await readFile(join(unrelatedDir, 'user-file.txt'), 'utf8'), 'precious user data\n');

  // Retiring the unowned failed instance is metadata-only and leaves unrelatedDir untouched!
  const retired = await third.controller.execute({
    action: 'retire',
    operationId: 'op-retire-failed-create',
    expectedRevision: third.storage.topology.configRevision,
    targetId: createdId,
    delayed: false,
    schedule: { delayHours: 0, retainHours: 1 },
  });
  assert.equal(retired.snapshot.instances.find((item) => item.id === createdId)?.state, 'cleaned');
  assert.equal(await readFile(join(unrelatedDir, 'user-file.txt'), 'utf8'), 'precious user data\n');
});

test('offline primary promotion fails closed on missing target without creating empty DB or corrupting old primary', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'hh-runtime-storage-offline-promote-missing-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const dataRoot = join(root, 'data');
  const installed = await createTestPluginCatalog(root);
  const ctx = makeRequestContext();

  const first = await openRuntimeStorage({
    dataRoot,
    exclusive: true,
    installedPlugins: installed,
  });
  await first.storage.transaction(ctx, async (tx) => {
    await tx.put('notes', { id: 'keep-1', expectedRevision: null, value: { ok: true } });
  });
  const missingTargetDir = join(dataRoot, 'db', 'instances', 'missing-target');
  const created = await first.controller.execute({
    action: 'create',
    operationId: 'op-create-peer-for-promote',
    expectedRevision: first.storage.topology.configRevision,
    format: { format: 'sqlite', formatVersion: 2 },
    config: { rootDir: missingTargetDir },
  });
  const peerId = created.snapshot.instances.find((i) => i.id !== 'standard-sqlite-v2-001')?.id;
  assert.ok(peerId);
  await closeRuntimeStorage(first);

  // Reopen once to provision peer cleanly to active.
  const second = await openRuntimeStorage({
    dataRoot,
    exclusive: true,
    installedPlugins: installed,
  });
  assert.equal(second.storage.topology.getInstance(peerId)?.state, 'active');

  // Schedule offline primary promotion to peerId.
  await second.controller.execute({
    action: 'requestPrimary',
    operationId: 'op-promote-offline',
    expectedRevision: second.storage.topology.configRevision,
    targetId: peerId,
    online: false,
  });
  await closeRuntimeStorage(second);

  // Delete the target directory before restart so promotion target is missing!
  await rm(missingTargetDir, { recursive: true, force: true });

  // Reopen: offline promotion MUST fail closed, preserve old primary, clear pendingPrimaryStorageId, and NOT create an empty shared.sqlite.
  const third = await openRuntimeStorage({
    dataRoot,
    exclusive: true,
    installedPlugins: installed,
  });
  t.after(() => closeRuntimeStorage(third));

  assert.equal(third.storage.topology.getPrimaryId(), 'standard-sqlite-v2-001');
  assert.equal(third.storage.topology.getLayout().pendingPrimaryStorageId, undefined);
  const rejectedPeer = third.storage.topology.getInstance(peerId);
  assert.match(rejectedPeer?.error ?? '', /offline_primary_promotion_failed/);
  await assert.rejects(() => stat(join(missingTargetDir, 'shared.sqlite')), { code: 'ENOENT' });

  // Old primary data is completely intact and served.
  const loaded = await third.storage.transaction(ctx, (tx) => tx.get('notes', 'keep-1'));
  assert.deepEqual(loaded?.value, { ok: true });
});

test('startRuntimeService fails closed with storage_plugin_unavailable when db.json exists and storage plugin is disabled', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'hh-runtime-storage-plugin-disabled-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const dataRoot = join(root, 'data');
  const installed = await createTestPluginCatalog(root);

  // Initialize db.json first.
  const initialized = await openRuntimeStorage({
    dataRoot,
    exclusive: true,
    installedPlugins: installed,
  });
  await closeRuntimeStorage(initialized);

  // Starting runtime service with storage-sqlite disabled MUST fail closed instead of opening legacy v1 sqlite!
  await assert.rejects(
    () =>
      startRuntimeService(
        {
          eventMaxAgeSeconds: 300,
          gateway: { host: '127.0.0.1', port: 0, allowedOrigins: [] },
          accounts: [
            { tenantId: 'default', accountId: 'local-user', token: 'token-1234567890abcdef' },
          ],
          logLevel: 'error',
          databasePath: join(dataRoot, 'db', 'pa.sqlite'),
          databasePathExplicit: false,
          storage: { dataRoot },
          debugExecution: false,
          agent: { provider: 'local', config: {}, baseDirectory: root },
          plugins: {
            'storage-sqlite': { enabled: false },
          },
          models: { providers: {} },
        },
        { installedPlugins: installed },
      ),
    (error) => error instanceof Error && error.message === 'storage_plugin_unavailable',
  );
});

test('openRuntimeStorage recovers cleanly if process crashed after v1->v2 published target before db.json was written', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'hh-runtime-storage-v1-crash-recovery-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const dataRoot = join(root, 'data');
  const legacyDbPath = join(dataRoot, 'db', 'pa.sqlite');
  const installed = await createTestPluginCatalog(root);
  const ctx = makeRequestContext();

  // Seed legacy v1 DB.
  const legacy = await openSqliteStorage({
    dataRoot,
    databasePath: legacyDbPath,
    exclusive: true,
  });
  try {
    await legacy.transaction(ctx, async (tx) => {
      await tx.put('crash-test', {
        id: 'row-1',
        expectedRevision: null,
        value: { recovered: true },
      });
    });
  } finally {
    await legacy.close();
  }

  // Run migration once, then simulate crash BEFORE db.json was persisted (delete db.json and restore intent file).
  const first = await openRuntimeStorage({
    dataRoot,
    databasePath: legacyDbPath,
    exclusive: true,
    legacyV1Policy: 'migrate',
    installedPlugins: installed,
  });
  await closeRuntimeStorage(first);

  const layoutPath = join(dataRoot, 'db', 'db.json');
  const targetDir = join(dataRoot, 'db', 'instances', 'standard-sqlite-v2-001');
  const intentPath = join(dataRoot, 'db', '.v1-migration-intent.json');
  const v2Meta = JSON.parse(await readFile(join(targetDir, 'v2-meta.json'), 'utf8'));
  assert.equal(typeof v2Meta.migrationRunId, 'string');
  assert.ok(v2Meta.migrationRunId.length > 0);
  assert.equal(typeof v2Meta.sourceFileKey, 'string');
  assert.ok(v2Meta.sourceFileKey.length > 0);

  await rm(layoutPath, { force: true });
  await writeFile(
    intentPath,
    JSON.stringify({
      version: 1,
      runId: v2Meta.migrationRunId,
      targetDir,
      targetId: 'standard-sqlite-v2-001',
      sourceFilePath: legacyDbPath,
      sourceFileKey: v2Meta.sourceFileKey,
      startedAt: new Date().toISOString(),
    }) + '\n',
  );

  // Reopen with legacyV1Policy: 'migrate' -> MUST finalize db.json from published target instead of failing target_not_empty!
  const recovered = await openRuntimeStorage({
    dataRoot,
    databasePath: legacyDbPath,
    exclusive: true,
    legacyV1Policy: 'migrate',
    installedPlugins: installed,
  });
  t.after(() => closeRuntimeStorage(recovered));

  assert.equal(recovered.startup, 'migrated');
  await stat(layoutPath);
  await assert.rejects(() => stat(intentPath), { code: 'ENOENT' });

  const loaded = await recovered.storage.transaction(ctx, (tx) => tx.get('crash-test', 'row-1'));
  assert.deepEqual(loaded?.value, { recovered: true });
});

test('openRuntimeStorage periodic due-retirement timer automatically detaches delayed retiring peer', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'hh-runtime-storage-periodic-retire-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const dataRoot = join(root, 'data');
  const installed = await createTestPluginCatalog(root);

  let currentMs = Date.parse('2026-12-05T10:00:00.000Z');
  const nowMs = () => currentMs;
  const nowIso = () => new Date(currentMs).toISOString();

  const first = await openRuntimeStorage({
    dataRoot,
    exclusive: true,
    installedPlugins: installed,
    nowMs,
    now: nowIso,
  });
  const created = await first.controller.execute({
    action: 'create',
    operationId: 'op-create-for-timer',
    expectedRevision: first.storage.topology.configRevision,
    format: { format: 'sqlite', formatVersion: 2 },
    config: { rootDir: join(dataRoot, 'db', 'instances', 'timer-peer') },
  });
  const peerId = created.snapshot.instances.find((i) => i.id !== 'standard-sqlite-v2-001')?.id;
  assert.ok(peerId);
  await closeRuntimeStorage(first);

  const running = await openRuntimeStorage({
    dataRoot,
    exclusive: true,
    installedPlugins: installed,
    retirementReconcileIntervalMs: 30,
    nowMs,
    now: nowIso,
  });
  t.after(() => closeRuntimeStorage(running));

  await running.controller.execute({
    action: 'retire',
    operationId: 'op-retire-delayed-timer',
    expectedRevision: running.storage.topology.configRevision,
    targetId: peerId,
    delayed: true,
    schedule: { delayHours: 1, retainHours: 24 },
  });
  assert.equal(running.storage.topology.getInstance(peerId)?.state, 'retiring');

  // Advance clock past delayHours (1h) + 2h extra -> periodic timer must automatically detach & retire peer!
  currentMs += 3 * 60 * 60 * 1000;
  const deadline = Date.now() + 2_000;
  while (
    Date.now() < deadline &&
    running.storage.topology.getInstance(peerId)?.state !== 'retired'
  ) {
    await new Promise((r) => setTimeout(r, 25));
  }
  const retiredPeer = running.storage.topology.getInstance(peerId);
  assert.equal(retiredPeer?.state, 'retired');
  assert.equal(running.storage.peerQueue.hasPeer(peerId), false);
  assert.equal(retiredPeer?.cleanupAt, currentMs + 24 * 60 * 60 * 1000);
});

test('openRuntimeStorage never hijacks an unrelated healthy v2 target dir across repeated migrate attempts', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'hh-runtime-storage-v1-no-hijack-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const dataRoot = join(root, 'data');
  const legacyDbPath = join(dataRoot, 'db', 'pa.sqlite');
  const targetDir = join(dataRoot, 'db', 'instances', 'standard-sqlite-v2-001');
  const layoutPath = join(dataRoot, 'db', 'db.json');
  const installed = await createTestPluginCatalog(root);
  const ctx = makeRequestContext();

  // 1. Pre-populate default v2 target dir with an unrelated healthy v2 database (v2-meta.json + shared.sqlite).
  const unrelatedV2 = await openRuntimeStorage({
    dataRoot,
    exclusive: true,
    installedPlugins: installed,
  });
  await unrelatedV2.storage.transaction(ctx, async (tx) => {
    await tx.put('unrelated', {
      id: 'keep-me',
      expectedRevision: null,
      value: { origin: 'unrelated-v2' },
    });
  });
  await closeRuntimeStorage(unrelatedV2);
  await writeFile(
    join(targetDir, 'v2-meta.json'),
    JSON.stringify({
      schemaVersion: 1,
      createdAt: new Date().toISOString(),
      migratedFrom: 'sqlite-v2',
    }) + '\n',
  );
  // Remove db.json so startup sees no layout, only legacy pa.sqlite + unrelated v2 target dir.
  await rm(layoutPath, { force: true });

  // 2. Seed a legacy v1 pa.sqlite.
  const legacy = await openSqliteStorage({
    dataRoot,
    databasePath: legacyDbPath,
    exclusive: true,
  });
  try {
    await legacy.transaction(ctx, async (tx) => {
      await tx.put('legacy-only', {
        id: 'v1-row',
        expectedRevision: null,
        value: { from: 'v1' },
      });
    });
  } finally {
    await legacy.close();
  }

  // 3. Call openRuntimeStorage(..., { legacyV1Policy: 'migrate' }) TWICE in a row ->
  //    BOTH calls MUST fail closed, never publish db.json, and leave the unrelated v2 DB untouched!
  for (let attempt = 1; attempt <= 2; attempt++) {
    await assert.rejects(
      () =>
        openRuntimeStorage({
          dataRoot,
          databasePath: legacyDbPath,
          exclusive: true,
          legacyV1Policy: 'migrate',
          installedPlugins: installed,
        }),
      (error) =>
        error instanceof Error && error.message.includes('storage_migration_target_not_empty'),
      `attempt #${attempt} must fail closed with storage_migration_target_not_empty`,
    );
    await assert.rejects(() => stat(layoutPath), { code: 'ENOENT' });
  }

  // Verify unrelated v2 DB content and v2-meta.json are completely untouched.
  const metaAfter = JSON.parse(await readFile(join(targetDir, 'v2-meta.json'), 'utf8'));
  assert.equal(metaAfter.migratedFrom, 'sqlite-v2');
  assert.equal(metaAfter.migrationRunId, undefined);
});

test('openRuntimeStorage opens active primary and active peers with existingOnly=true on load_layout', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'hh-runtime-storage-existing-only-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const dataRoot = join(root, 'data');
  const installed = await createTestPluginCatalog(root);
  const primaryDir = join(dataRoot, 'db', 'instances', 'standard-sqlite-v2-001');
  const peerDir = join(dataRoot, 'db', 'instances', 'peer-existing-only');

  // 1. Initialize primary + create and provision an active peer.
  const first = await openRuntimeStorage({
    dataRoot,
    exclusive: true,
    installedPlugins: installed,
  });
  const created = await first.controller.execute({
    action: 'create',
    operationId: 'op-create-peer-existing-only',
    expectedRevision: first.storage.topology.configRevision,
    format: { format: 'sqlite', formatVersion: 2 },
    config: { rootDir: peerDir },
  });
  const peerId = created.snapshot.instances.find((i) => i.id !== 'standard-sqlite-v2-001')?.id;
  assert.ok(peerId);
  await closeRuntimeStorage(first);

  const second = await openRuntimeStorage({
    dataRoot,
    exclusive: true,
    installedPlugins: installed,
  });
  assert.equal(second.storage.topology.getInstance(peerId)?.state, 'active');
  await closeRuntimeStorage(second);

  // 2. Delete active peer directory -> restart MUST degrade peer to needs_rebuild and NOT recreate peerDir!
  await rm(peerDir, { recursive: true, force: true });
  const afterPeerDeleted = await openRuntimeStorage({
    dataRoot,
    exclusive: true,
    installedPlugins: installed,
  });
  const degradedPeer = afterPeerDeleted.storage.topology.getInstance(peerId);
  assert.equal(degradedPeer?.state, 'needs_rebuild');
  assert.match(degradedPeer?.error ?? '', /storage_v2_missing_primary/);
  await assert.rejects(() => stat(peerDir), { code: 'ENOENT' });
  await closeRuntimeStorage(afterPeerDeleted);

  // 3. Delete active primary directory -> restart MUST fail closed and NOT recreate primaryDir!
  await rm(primaryDir, { recursive: true, force: true });
  await assert.rejects(
    () =>
      openRuntimeStorage({
        dataRoot,
        exclusive: true,
        installedPlugins: installed,
      }),
    (error) => error instanceof Error && error.message.includes('storage_v2_missing_primary'),
  );
  await assert.rejects(() => stat(primaryDir), { code: 'ENOENT' });
});

test('openRuntimeStorage forwards legacyScope/legacyWorkspaceId to sqlite@1, avoids false path overlap for v1 peer, and resolves rootDir-only v1 primary', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'hh-runtime-storage-v1-peer-and-scope-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const dataRoot = join(root, 'data');
  const legacyDbPath = join(dataRoot, 'db', 'pa.sqlite');
  const installed = await createTestPluginCatalog(root);
  const v2Plugins = await installed.storages();
  const ctx = makeRequestContext();

  // Seed legacy v1 DB at <dataRoot>/db/pa.sqlite.
  const legacy = await openSqliteStorage({
    dataRoot,
    databasePath: legacyDbPath,
    exclusive: true,
  });
  try {
    await legacy.transaction(ctx, async (tx) => {
      await tx.put('v1-peer-test', {
        id: 'k-1',
        expectedRevision: null,
        value: { ok: true },
      });
    });
  } finally {
    await legacy.close();
  }

  // Stub sqlite@1 plugin that captures StorageBackendOpenContext and provides a healthy StorageBackend.
  const capturedOpenContexts = [];
  const createStubV1Plugin = () => ({
    manifest: {
      id: 'storage-sqlite-v1',
      kind: 'storage',
      version: '0.1.0',
      contractVersion: 1,
      implementation: 'implemented',
      name: 'SQLite v1 (stub)',
    },
    storageFormat: {
      format: 'sqlite',
      formatVersion: 1,
      displayName: 'SQLite v1 (legacy)',
      creatable: false,
      factory: {
        async open(context) {
          capturedOpenContexts.push(context);
          return {
            id: context.instanceId,
            format: 'sqlite',
            formatVersion: 1,
            capabilities: {},
            reader: {
              async maxSeq() {
                return 0;
              },
              records: {},
              accounts: {},
              planning: {},
              memory: {},
              stats: {},
            },
            writer: {
              async apply() {},
            },
            async health() {
              return { ok: true };
            },
            async close() {},
          };
        },
      },
    },
  });

  const combinedPlugins = [...v2Plugins, createStubV1Plugin()];
  const expectedScope = { tenantId: 't-legacy', accountId: 'a-legacy', agentId: 'default' };
  const expectedWorkspaceId = 'ws-legacy-1';

  // 1. Migrate v1 -> v2 with registerMigratedV1Peer: true and legacyScope/legacyWorkspaceId.
  const migrated = await openRuntimeStorage({
    dataRoot,
    databasePath: legacyDbPath,
    exclusive: true,
    legacyV1Policy: 'migrate',
    legacyScope: expectedScope,
    legacyWorkspaceId: expectedWorkspaceId,
    installedPlugins: installed,
    storagePlugins: combinedPlugins,
  });

  // Verify sqlite@1 received legacyScope, legacyWorkspaceId, existingOnly: true, and databasePath.
  assert.equal(capturedOpenContexts.length, 1);
  assert.equal(capturedOpenContexts[0].existingOnly, true);
  assert.deepEqual(capturedOpenContexts[0].options?.legacyScope, expectedScope);
  assert.equal(capturedOpenContexts[0].options?.legacyWorkspaceId, expectedWorkspaceId);
  assert.equal(capturedOpenContexts[0].options?.databasePath, legacyDbPath);

  // Verify persisted v1 peer config stores ONLY databasePath (NOT rootDir=<dataRoot>/db).
  const v1Peer = migrated.storage.topology.getInstance('standard-sqlite-v1-001');
  assert.ok(v1Peer);
  assert.equal(v1Peer.state, 'active');
  assert.deepEqual(v1Peer.config, { databasePath: legacyDbPath });

  // Verify creatable: false sqlite@1 format is excluded from snapshot.formats.
  const listed = await migrated.controller.execute({ action: 'list' });
  assert.equal(
    listed.snapshot.formats.some((f) => f.format === 'sqlite' && f.formatVersion === 1),
    false,
  );

  // 2. Create a new sqlite@2 peer under <dataRoot>/db/instances/new-v2-peer -> MUST succeed (no false overlap with v1 peer!).
  const newV2PeerDir = join(dataRoot, 'db', 'instances', 'new-v2-peer');
  const created = await migrated.controller.execute({
    action: 'create',
    operationId: 'op-create-v2-with-v1-peer',
    expectedRevision: migrated.storage.topology.configRevision,
    format: { format: 'sqlite', formatVersion: 2 },
    config: { rootDir: newV2PeerDir },
  });
  const newV2PeerId = created.snapshot.instances.find(
    (i) => i.id !== 'standard-sqlite-v2-001' && i.id !== 'standard-sqlite-v1-001',
  )?.id;
  assert.ok(newV2PeerId);
  await closeRuntimeStorage(migrated);

  // Restart to provision the new sqlite@2 peer alongside the active sqlite@1 peer -> MUST succeed!
  const restarted = await openRuntimeStorage({
    dataRoot,
    databasePath: legacyDbPath,
    exclusive: true,
    legacyScope: expectedScope,
    legacyWorkspaceId: expectedWorkspaceId,
    installedPlugins: installed,
    storagePlugins: combinedPlugins,
  });
  t.after(() => closeRuntimeStorage(restarted));
  assert.equal(restarted.storage.topology.getInstance(newV2PeerId)?.state, 'active');

  // 3. Also verify a sqlite@1 primary configured ONLY via config.rootDir migrates <rootDir>/pa.sqlite!
  const customRoot = join(root, 'custom-v1-root');
  const customV1Dir = join(customRoot, 'custom-v1-instance');
  const customV1File = join(customV1Dir, 'pa.sqlite');
  const customV2TargetDir = join(customRoot, 'db', 'instances', 'v2-from-rootdir');
  const customLayoutPath = join(customRoot, 'db', 'db.json');

  const customLegacy = await openSqliteStorage({
    dataRoot: customV1Dir,
    databasePath: customV1File,
    exclusive: true,
  });
  try {
    await customLegacy.transaction(ctx, async (tx) => {
      await tx.put('rootdir-only', {
        id: 'from-rootdir',
        expectedRevision: null,
        value: { source: 'custom-rootdir-pa-sqlite' },
      });
    });
  } finally {
    await customLegacy.close();
  }

  await mkdir(join(customRoot, 'db'), { recursive: true, mode: 0o700 });
  const nowIso = new Date().toISOString();
  await writeFile(
    customLayoutPath,
    JSON.stringify(
      {
        configRevision: 1,
        primaryStorageId: 'v1-primary-rootdir',
        instances: [
          {
            id: 'v1-primary-rootdir',
            format: 'sqlite',
            formatVersion: 1,
            config: { rootDir: customV1Dir },
            state: 'active',
            owned: false,
            updatedAt: nowIso,
          },
          {
            id: 'v2-from-rootdir',
            format: 'sqlite',
            formatVersion: 2,
            config: { rootDir: customV2TargetDir },
            state: 'provisioning',
            owned: false,
            updatedAt: nowIso,
          },
        ],
      },
      null,
      2,
    ) + '\n',
  );

  const customOpened = await openRuntimeStorage({
    dataRoot: customRoot,
    exclusive: true,
    installedPlugins: installed,
    storagePlugins: combinedPlugins,
  });
  t.after(() => closeRuntimeStorage(customOpened));

  const provisionedV2 = customOpened.storage.topology.getInstance('v2-from-rootdir');
  assert.equal(provisionedV2?.state, 'active');
  const v2Backend = customOpened.storage.topology.getBackend('v2-from-rootdir');
  assert.ok(v2Backend);
  const migratedRow = await v2Backend.reader.records.get(ctx.scope, 'rootdir-only', 'from-rootdir');
  assert.deepEqual(migratedRow?.value, { source: 'custom-rootdir-pa-sqlite' });
});

test('openRuntimeStorage marks active peers needs_rebuild (unclean_shutdown) when .peer-dirty.json survives a crash and rejects online requestPrimary', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'hh-runtime-storage-dirty-peer-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const dataRoot = join(root, 'data');
  const dirtyMarkerPath = join(dataRoot, 'db', '.peer-dirty.json');
  const installed = await createTestPluginCatalog(root);
  const ctx = makeRequestContext();

  // 1. Initialize primary and provision an active v2 peer.
  const first = await openRuntimeStorage({
    dataRoot,
    exclusive: true,
    installedPlugins: installed,
  });
  const created = await first.controller.execute({
    action: 'create',
    operationId: 'op-create-dirty-peer',
    expectedRevision: first.storage.topology.configRevision,
    format: { format: 'sqlite', formatVersion: 2 },
    config: { rootDir: join(dataRoot, 'db', 'instances', 'peer-dirty-test') },
  });
  const peerId = created.snapshot.instances.find((i) => i.id !== 'standard-sqlite-v2-001')?.id;
  assert.ok(peerId);
  await closeRuntimeStorage(first);

  // Reopen so the peer transitions provisioning -> active.
  const activeRun = await openRuntimeStorage({
    dataRoot,
    exclusive: true,
    installedPlugins: installed,
    dirtyClearDelayMs: 60_000,
  });
  assert.equal(activeRun.storage.topology.getInstance(peerId)?.state, 'active');

  // Perform a write -> .peer-dirty.json MUST be persisted on disk immediately on empty->non-empty!
  await activeRun.storage.transaction(ctx, async (tx) => {
    await tx.put('dirty-test', {
      id: 'k-1',
      expectedRevision: null,
      value: { ok: true },
    });
  });
  await stat(dirtyMarkerPath);

  // Clean close clears .peer-dirty.json once active peer drains.
  await closeRuntimeStorage(activeRun);
  await assert.rejects(() => stat(dirtyMarkerPath), { code: 'ENOENT' });

  // 2. Simulate an abrupt crash leaving .peer-dirty.json behind on disk!
  await writeFile(
    dirtyMarkerPath,
    JSON.stringify({ version: 1, markedAt: new Date().toISOString(), pid: 99999 }) + '\n',
  );

  // 3. Restart -> active peer MUST be marked needs_rebuild (unclean_shutdown), marker removed, and online requestPrimary REJECTED!
  const afterCrash = await openRuntimeStorage({
    dataRoot,
    exclusive: true,
    installedPlugins: installed,
  });
  t.after(() => closeRuntimeStorage(afterCrash));

  await assert.rejects(() => stat(dirtyMarkerPath), { code: 'ENOENT' });
  const crashedPeer = afterCrash.storage.topology.getInstance(peerId);
  assert.equal(crashedPeer?.state, 'needs_rebuild');
  assert.equal(crashedPeer?.error, 'unclean_shutdown');
  assert.equal(afterCrash.storage.peerQueue.hasPeer(peerId), false);

  await assert.rejects(
    () =>
      afterCrash.controller.execute({
        action: 'requestPrimary',
        operationId: 'op-promote-dirty-peer',
        expectedRevision: afterCrash.storage.topology.configRevision,
        targetId: peerId,
        online: true,
      }),
    /needs_rebuild/,
  );
});

test('openRuntimeStorage falls back safely to open_v1 on recoverable disk-space failure with backoff, while target_not_empty still fails closed', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'hh-runtime-storage-v1-fallback-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const dataRoot = join(root, 'data');
  const legacyDbPath = join(dataRoot, 'db', 'pa.sqlite');
  const layoutPath = join(dataRoot, 'db', 'db.json');
  const failedMarkerPath = join(dataRoot, 'db', '.v1-migration-failed.json');
  const installed = await createTestPluginCatalog(root);
  const v2Plugins = await installed.storages();
  const ctx = makeRequestContext();

  // Seed legacy v1 database.
  const legacy = await openSqliteStorage({
    dataRoot,
    databasePath: legacyDbPath,
    exclusive: true,
  });
  try {
    await legacy.transaction(ctx, async (tx) => {
      await tx.put('fallback-notes', {
        id: 'n-fallback',
        expectedRevision: null,
        value: { status: 'safe-in-v1' },
      });
    });
  } finally {
    await legacy.close();
  }

  let v1OpenCount = 0;
  const stubV1Plugin = {
    manifest: {
      id: 'storage-sqlite-v1',
      kind: 'storage',
      version: '0.1.0',
      contractVersion: 1,
      implementation: 'implemented',
      name: 'SQLite v1 (stub)',
    },
    storageFormat: {
      format: 'sqlite',
      formatVersion: 1,
      displayName: 'SQLite v1 (legacy)',
      creatable: false,
      factory: {
        async open(context) {
          v1OpenCount += 1;
          return {
            id: context.instanceId,
            format: 'sqlite',
            formatVersion: 1,
            capabilities: {},
            reader: {
              async maxSeq() {
                return 0;
              },
              records: {},
              accounts: {},
              planning: {},
              memory: {},
              stats: {},
            },
            writer: {
              async apply() {},
            },
            async health() {
              return { ok: true };
            },
            async close() {},
          };
        },
      },
    },
  };
  const combinedPlugins = [...v2Plugins, stubV1Plugin];

  let currentMs = Date.parse('2026-12-05T10:00:00.000Z');
  const nowMs = () => currentMs;
  const nowIso = () => new Date(currentMs).toISOString();

  // 1. Trigger storage_insufficient_disk_space via huge minFreeSpaceHeadroomBytes -> falls back cleanly to open_v1!
  const fallbackHandle = await openRuntimeStorage({
    dataRoot,
    databasePath: legacyDbPath,
    exclusive: true,
    legacyV1Policy: 'migrate',
    fallbackToV1OnMigrationFailure: true,
    minFreeSpaceHeadroomBytes: 1024 ** 5, // 1 PiB -> guaranteed ENOSPC preflight failure
    installedPlugins: installed,
    storagePlugins: combinedPlugins,
    nowMs,
    now: nowIso,
  });

  assert.equal(fallbackHandle.startup, 'ready');
  assert.equal(fallbackHandle.schemaVersion, 1);
  assert.equal(fallbackHandle.databasePath, legacyDbPath);
  assert.equal(v1OpenCount, 1);
  await assert.rejects(() => stat(layoutPath), { code: 'ENOENT' });

  const marker = JSON.parse(await readFile(failedMarkerPath, 'utf8'));
  assert.equal(marker.version, 1);
  assert.match(marker.reason, /storage_insufficient_disk_space/);
  assert.ok(Date.parse(marker.retryAfter) > currentMs);
  await closeRuntimeStorage(fallbackHandle);

  // 2. Subsequent launch BEFORE retryAfter (even with normal disk headroom) skips migration and opens v1 directly!
  currentMs += 60 * 60 * 1000; // +1 hour (< 6h backoff)
  const skippedRetry = await openRuntimeStorage({
    dataRoot,
    databasePath: legacyDbPath,
    exclusive: true,
    legacyV1Policy: 'migrate',
    fallbackToV1OnMigrationFailure: true,
    minFreeSpaceHeadroomBytes: 0,
    installedPlugins: installed,
    storagePlugins: combinedPlugins,
    nowMs,
    now: nowIso,
  });
  assert.equal(skippedRetry.startup, 'ready');
  assert.equal(skippedRetry.schemaVersion, 1);
  assert.equal(v1OpenCount, 2);
  await assert.rejects(() => stat(layoutPath), { code: 'ENOENT' });
  await closeRuntimeStorage(skippedRetry);

  // 3. Once retryAfter expires, migration retries and succeeds (clears marker, writes db.json)!
  currentMs += 6 * 60 * 60 * 1000; // +6 hours (past retryAfter)
  const retriedSuccess = await openRuntimeStorage({
    dataRoot,
    databasePath: legacyDbPath,
    exclusive: true,
    legacyV1Policy: 'migrate',
    fallbackToV1OnMigrationFailure: true,
    minFreeSpaceHeadroomBytes: 0,
    installedPlugins: installed,
    storagePlugins: combinedPlugins,
    nowMs,
    now: nowIso,
  });
  assert.equal(retriedSuccess.startup, 'migrated');
  assert.equal(retriedSuccess.schemaVersion, 2);
  await stat(layoutPath);
  await assert.rejects(() => stat(failedMarkerPath), { code: 'ENOENT' });
  const migratedNote = await retriedSuccess.storage.transaction(ctx, (tx) =>
    tx.get('fallback-notes', 'n-fallback'),
  );
  assert.deepEqual(migratedNote?.value, { status: 'safe-in-v1' });
  await closeRuntimeStorage(retriedSuccess);

  // 4. Verify storage_migration_target_not_empty ALWAYS fails closed even when fallbackToV1OnMigrationFailure=true!
  const hijackDataRoot = join(root, 'hijack-data');
  const hijackV1Path = join(hijackDataRoot, 'db', 'pa.sqlite');
  const hijackTargetDir = join(hijackDataRoot, 'db', 'instances', 'standard-sqlite-v2-001');
  await mkdir(hijackTargetDir, { recursive: true, mode: 0o700 });
  await writeFile(join(hijackTargetDir, 'unrelated.txt'), 'do not touch\n');

  const hijackLegacy = await openSqliteStorage({
    dataRoot: hijackDataRoot,
    databasePath: hijackV1Path,
    exclusive: true,
  });
  await hijackLegacy.close();

  await assert.rejects(
    () =>
      openRuntimeStorage({
        dataRoot: hijackDataRoot,
        databasePath: hijackV1Path,
        exclusive: true,
        legacyV1Policy: 'migrate',
        fallbackToV1OnMigrationFailure: true,
        installedPlugins: installed,
        storagePlugins: combinedPlugins,
      }),
    (error) =>
      error instanceof Error && error.message.includes('storage_migration_target_not_empty'),
  );
  await assert.rejects(() => stat(join(hijackDataRoot, 'db', '.v1-migration-failed.json')), {
    code: 'ENOENT',
  });
  await assert.rejects(() => stat(join(hijackDataRoot, 'db', 'db.json')), { code: 'ENOENT' });
});

test('openRuntimeStorage emits migration liveness heartbeats and forwards legacyScope/legacyWorkspaceId to migrateFromV1', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'hh-runtime-storage-mig-heartbeat-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const dataRoot = join(root, 'data');
  const legacyDbPath = join(dataRoot, 'db', 'pa.sqlite');
  const installed = await createTestPluginCatalog(root);
  const [baseV2Plugin] = await installed.storages();

  // Seed legacy v1 DB.
  const legacy = await openSqliteStorage({
    dataRoot,
    databasePath: legacyDbPath,
    exclusive: true,
  });
  await legacy.close();

  let capturedRequest;
  const slowV2Plugin = {
    ...baseV2Plugin,
    async migrateFromV1(req) {
      capturedRequest = req;
      req.onProgress?.({ phase: 'copy', completed: 1, total: 2 });
      // Pause longer than migrationHeartbeatIntervalMs so multiple heartbeats fire.
      await new Promise((r) => setTimeout(r, 95));
      return baseV2Plugin.migrateFromV1(req);
    },
  };

  const events = [];
  let assertChecks = 0;
  const expectedScope = { tenantId: 't-hb', accountId: 'a-hb', agentId: 'default' };
  const handle = await openRuntimeStorage({
    dataRoot,
    databasePath: legacyDbPath,
    exclusive: true,
    legacyV1Policy: 'migrate',
    legacyScope: expectedScope,
    legacyWorkspaceId: 'ws-hb-1',
    migrationHeartbeatIntervalMs: 25,
    installedPlugins: installed,
    storagePlugins: [slowV2Plugin],
    reportStartupMigration: (progress) => {
      assert.equal(isRuntimeStartupMigrationProgress(progress), true);
      events.push(progress);
    },
    assertStartupMigrationCurrent: () => {
      assertChecks += 1;
    },
  });
  t.after(() => closeRuntimeStorage(handle));

  assert.equal(handle.startup, 'migrated');
  assert.deepEqual(capturedRequest?.legacyScope, expectedScope);
  assert.equal(capturedRequest?.legacyWorkspaceId, 'ws-hb-1');
  assert.ok(capturedRequest?.signal instanceof AbortSignal);

  const copyHeartbeats = events.filter(
    (e) => e.phase === 'copy' && e.completed === 1 && e.total === 2,
  );
  assert.ok(
    copyHeartbeats.length >= 2,
    `expected repeated liveness heartbeats during silent migration step, got ${copyHeartbeats.length}`,
  );
  assert.ok(copyHeartbeats.every((e) => typeof e.atMs === 'number' && e.atMs >= 0));
  assert.ok(assertChecks >= 3);
});

test('openRuntimeStorage timed 24h v1 dual-write, updateSchedule, online v2->v1->v2 rollback, and 72h file-scoped v1 cleanup', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'hh-runtime-storage-timed-v1-lifecycle-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const dataRoot = join(root, 'data');
  const legacyDbPath = join(dataRoot, 'db', 'pa.sqlite');
  const layoutPath = join(dataRoot, 'db', 'db.json');
  const v2PrimaryDir = join(dataRoot, 'db', 'instances', 'standard-sqlite-v2-001');
  const installed = await createTestPluginCatalog(root);
  const v2Plugins = await installed.storages();
  const ctx = makeRequestContext();
  const HOUR_MS = 60 * 60 * 1000;

  // Seed legacy v1 DB with data.
  const legacy = await openSqliteStorage({
    dataRoot,
    databasePath: legacyDbPath,
    exclusive: true,
  });
  try {
    await legacy.transaction(ctx, async (tx) => {
      await tx.put('timed-v1', {
        id: 'row-1',
        expectedRevision: null,
        value: { origin: 'v1' },
      });
    });
  } finally {
    await legacy.close();
  }

  let v1OpenCount = 0;
  let v1ClosedCount = 0;
  const stubV1Plugin = {
    manifest: {
      id: 'storage-sqlite-v1',
      kind: 'storage',
      version: '0.1.0',
      contractVersion: 1,
      implementation: 'implemented',
      name: 'SQLite v1 (stub)',
    },
    storageFormat: {
      format: 'sqlite',
      formatVersion: 1,
      displayName: 'SQLite v1 (legacy)',
      creatable: false,
      factory: {
        async open(context) {
          v1OpenCount += 1;
          return {
            id: context.instanceId,
            format: 'sqlite',
            formatVersion: 1,
            capabilities: {},
            reader: {
              async maxSeq() {
                return 0;
              },
              records: {},
              accounts: {},
              planning: {},
              memory: {},
              stats: {},
            },
            writer: {
              async apply() {},
            },
            async health() {
              return { ok: true };
            },
            async close() {
              v1ClosedCount += 1;
            },
          };
        },
      },
    },
  };
  const combinedPlugins = [...v2Plugins, stubV1Plugin];

  let currentMs = Date.parse('2026-12-05T10:00:00.000Z');
  const nowMs = () => currentMs;
  const nowIso = () => new Date(currentMs).toISOString();

  // 1. Validate invalid migratedV1PeerRetainHours < 1 fails fast before migration.
  await assert.rejects(
    () =>
      openRuntimeStorage({
        dataRoot,
        databasePath: legacyDbPath,
        exclusive: true,
        legacyV1Policy: 'migrate',
        migratedV1PeerRetainHours: 0,
        installedPlugins: installed,
        storagePlugins: combinedPlugins,
        nowMs,
        now: nowIso,
      }),
    /at least 1 hour/,
  );

  // 2. Migrate v1 -> v2 with registerMigratedV1Peer: true -> defaults to 24h dual-write + 72h file cleanup proof.
  const migrated = await openRuntimeStorage({
    dataRoot,
    databasePath: legacyDbPath,
    exclusive: true,
    legacyV1Policy: 'migrate',
    registerMigratedV1Peer: true,
    retirementReconcileIntervalMs: 25,
    installedPlugins: installed,
    storagePlugins: combinedPlugins,
    nowMs,
    now: nowIso,
  });
  t.after(() => closeRuntimeStorage(migrated));

  const v1Peer = migrated.storage.topology.getInstance('standard-sqlite-v1-001');
  assert.ok(v1Peer);
  assert.equal(v1Peer.state, 'active');
  assert.equal(v1Peer.owned, true);
  assert.equal(v1Peer.cleanupProof?.kind, 'file');
  assert.ok(v1Peer.cleanupProof?.fileKey);
  assert.equal(v1Peer.retireAt, currentMs + 24 * HOUR_MS);
  assert.equal(v1Peer.retainHours, 72);
  assert.equal(v1Peer.cleanupAt, currentMs + (24 + 72) * HOUR_MS);

  // 3. Online rollback v2 -> v1 -> v2 during dual-write window works cleanly and clears schedule when v1 is Primary!
  const toV1 = await migrated.controller.execute({
    action: 'requestPrimary',
    operationId: 'op-rollback-to-v1',
    expectedRevision: migrated.storage.topology.configRevision,
    targetId: 'standard-sqlite-v1-001',
    online: true,
  });
  assert.equal(toV1.snapshot.primaryStorageId, 'standard-sqlite-v1-001');
  const promotedV1 = toV1.snapshot.instances.find((i) => i.id === 'standard-sqlite-v1-001');
  assert.equal(promotedV1?.retireAt, undefined);
  assert.equal(promotedV1?.cleanupAt, undefined);
  assert.equal(promotedV1?.retainHours, undefined);

  const backToV2 = await migrated.controller.execute({
    action: 'requestPrimary',
    operationId: 'op-return-to-v2',
    expectedRevision: toV1.snapshot.configRevision,
    targetId: 'standard-sqlite-v2-001',
    online: true,
  });
  assert.equal(backToV2.snapshot.primaryStorageId, 'standard-sqlite-v2-001');

  // 4. Manual updateSchedule({ delayHours: 0 }) immediately detaches v1 peer while preserving pa.sqlite on disk!
  const stopped = await migrated.controller.execute({
    action: 'updateSchedule',
    operationId: 'op-stop-v1-dual-write',
    expectedRevision: backToV2.snapshot.configRevision,
    targetId: 'standard-sqlite-v1-001',
    delayHours: 0,
  });
  const retiredV1 = stopped.snapshot.instances.find((i) => i.id === 'standard-sqlite-v1-001');
  assert.equal(retiredV1?.state, 'retired');
  assert.equal(migrated.storage.peerQueue.hasPeer('standard-sqlite-v1-001'), false);
  assert.equal(v1ClosedCount, 1);
  await stat(legacyDbPath);

  // 5. updateSchedule({ retainHours: 0 }) rejected; updateSchedule({ retainHours: 1 }) accepted.
  await assert.rejects(
    () =>
      migrated.controller.execute({
        action: 'updateSchedule',
        operationId: 'op-v1-retain-zero',
        expectedRevision: stopped.snapshot.configRevision,
        targetId: 'standard-sqlite-v1-001',
        retainHours: 0,
      }),
    /at least 1 hour/,
  );

  const shortened = await migrated.controller.execute({
    action: 'updateSchedule',
    operationId: 'op-v1-retain-1h',
    expectedRevision: stopped.snapshot.configRevision,
    targetId: 'standard-sqlite-v1-001',
    retainHours: 1,
  });
  const shortenedV1 = shortened.snapshot.instances.find((i) => i.id === 'standard-sqlite-v1-001');
  assert.equal(shortenedV1?.retainHours, 1);
  assert.equal(shortenedV1?.cleanupAt, currentMs + 1 * HOUR_MS);

  // Seed direct SQLite sidecars next to pa.sqlite to prove file-scoped cleanup deletes them too.
  const walPath = `${legacyDbPath}-wal`;
  const shmPath = `${legacyDbPath}-shm`;
  await writeFile(walPath, 'wal-bytes', { mode: 0o600 });
  await writeFile(shmPath, 'shm-bytes', { mode: 0o600 });

  // 6. Advancing clock past cleanupAt triggers automatic verified file cleanup of pa.sqlite + sidecars
  // while keeping db.json and standard-sqlite-v2-001 completely intact!
  currentMs += 1 * HOUR_MS;
  const deadline = Date.now() + 2_000;
  while (
    Date.now() < deadline &&
    migrated.storage.topology.getInstance('standard-sqlite-v1-001')?.state !== 'cleaned'
  ) {
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.equal(migrated.storage.topology.getInstance('standard-sqlite-v1-001')?.state, 'cleaned');
  await assert.rejects(() => stat(legacyDbPath), { code: 'ENOENT' });
  await assert.rejects(() => stat(walPath), { code: 'ENOENT' });
  await assert.rejects(() => stat(shmPath), { code: 'ENOENT' });
  await stat(layoutPath);
  await stat(join(v2PrimaryDir, 'shared.sqlite'));

  // Primary v2 data remains completely readable!
  const row = await migrated.storage.transaction(ctx, (tx) => tx.get('timed-v1', 'row-1'));
  assert.deepEqual(row?.value, { origin: 'v1' });

  // 7. Also verify load_layout skips opening an already-due timed active peer on restart!
  const restartRoot = join(root, 'due-restart');
  const restartV1Path = join(restartRoot, 'db', 'pa.sqlite');
  const legacy2 = await openSqliteStorage({
    dataRoot: restartRoot,
    databasePath: restartV1Path,
    exclusive: true,
  });
  await legacy2.close();

  v1OpenCount = 0;
  const initialMig = await openRuntimeStorage({
    dataRoot: restartRoot,
    databasePath: restartV1Path,
    exclusive: true,
    legacyV1Policy: 'migrate',
    retirementReconcileIntervalMs: 0,
    installedPlugins: installed,
    storagePlugins: combinedPlugins,
    nowMs,
    now: nowIso,
  });
  assert.equal(v1OpenCount, 1);
  await closeRuntimeStorage(initialMig);

  // Advance past 24h dual-write window while offline -> restart skips opening v1 backend and transitions it directly to retired!
  currentMs += 25 * HOUR_MS;
  const reopened = await openRuntimeStorage({
    dataRoot: restartRoot,
    databasePath: restartV1Path,
    exclusive: true,
    retirementReconcileIntervalMs: 0,
    installedPlugins: installed,
    storagePlugins: combinedPlugins,
    nowMs,
    now: nowIso,
  });
  t.after(() => closeRuntimeStorage(reopened));
  assert.equal(v1OpenCount, 1, 'due active v1 peer should not be opened on load_layout');
  assert.equal(reopened.storage.topology.getInstance('standard-sqlite-v1-001')?.state, 'retired');
  await stat(restartV1Path);
});

test('openRuntimeStorage reports directoryPath, SQLite stats (DB/table counts & bytes), permanent retention, and legacy ID canonical naming', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'hh-runtime-storage-stats-legacy-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const dataRoot = join(root, 'data');
  const legacyV1Path = join(dataRoot, 'db', 'pa.sqlite');
  const legacy = await openSqliteStorage({
    dataRoot,
    databasePath: legacyV1Path,
    exclusive: true,
  });
  const scope = { tenantId: 't-stats', accountId: 'a-stats', agentId: 'g-stats' };
  const ctx = { scope, principalId: 'a-stats', requestId: 'req-stats', traceId: 'trace-stats' };
  await legacy.transaction(ctx, async (tx) => {
    await tx.put('notes', { id: 'n1', expectedRevision: null, value: { title: 'hello' } });
  });
  await legacy.close();

  const HOUR_MS = 60 * 60 * 1000;
  const installed = await createTestPluginCatalog(root);
  const basePlugins = await installed.storages();
  const v1Plugin = {
    manifest: {
      id: 'storage-sqlite-v1',
      kind: 'storage',
      version: '0.1.0',
      contractVersion: 1,
      implementation: 'implemented',
      name: 'SQLite v1 (stub)',
    },
    storageFormat: {
      format: 'sqlite',
      formatVersion: 1,
      type: 'standard',
      displayName: 'SQLite v1 (legacy)',
      creatable: false,
      factory: {
        async open(context) {
          return {
            id: context.instanceId,
            format: 'sqlite',
            formatVersion: 1,
            capabilities: {},
            reader: {
              async maxSeq() {
                return 0;
              },
              records: {},
              accounts: {},
              planning: {},
              memory: {},
              stats: {},
            },
            writer: {
              async apply() {},
            },
            async health() {
              return { ok: true };
            },
            async close() {},
          };
        },
      },
    },
  };
  const combinedPlugins = [...basePlugins, v1Plugin];

  let currentMs = Date.parse('2026-12-06T00:00:00.000Z');
  const nowMs = () => currentMs;
  const nowIso = () => new Date(currentMs).toISOString();

  const opened = await openRuntimeStorage({
    dataRoot,
    databasePath: legacyV1Path,
    exclusive: true,
    legacyV1Policy: 'migrate',
    retirementReconcileIntervalMs: 0,
    installedPlugins: installed,
    storagePlugins: combinedPlugins,
    nowMs,
    now: nowIso,
  });
  t.after(() => closeRuntimeStorage(opened));

  const listed = await opened.controller.execute({ action: 'list' });
  const v2 = listed.snapshot.instances.find((item) => item.id === 'standard-sqlite-v2-001');
  const v1 = listed.snapshot.instances.find((item) => item.id === 'standard-sqlite-v1-001');
  assert.ok(v2);
  assert.ok(v1);
  assert.equal(v2.name, 'standard-sqlite-v2-001');
  assert.equal(v2.type, 'standard');
  assert.equal(v2.directoryPath, join(dataRoot, 'db', 'instances', 'standard-sqlite-v2-001'));
  assert.ok(
    v2.stats && v2.stats.databaseCount >= 2,
    'expected v2 to report shared + PA sqlite DBs',
  );
  assert.ok(v2.stats && v2.stats.tableCount > 0, 'expected v2 to report SQLite table count');
  assert.ok(v2.stats && v2.stats.totalBytes > 0, 'expected v2 to report total disk bytes');

  assert.equal(v1.name, 'standard-sqlite-v1-001');
  assert.equal(v1.type, 'standard');
  assert.equal(v1.directoryPath, join(dataRoot, 'db'));
  assert.equal(v1.stats?.databaseCount, 1);
  assert.ok(v1.stats && v1.stats.tableCount > 0, 'expected v1 to report SQLite table count');
  assert.ok(v1.stats && v1.stats.totalBytes > 0, 'expected v1 to report total disk bytes');

  // Stop dual-write immediately with permanent retention -> never deleted on reopen/reconcile.
  const stoppedPerm = await opened.controller.execute({
    action: 'updateSchedule',
    operationId: 'op-stop-perm-1',
    expectedRevision: listed.snapshot.configRevision,
    targetId: 'standard-sqlite-v1-001',
    delayHours: 0,
    retainPermanently: true,
  });
  const retiredPerm = stoppedPerm.snapshot.instances.find(
    (item) => item.id === 'standard-sqlite-v1-001',
  );
  assert.equal(retiredPerm?.state, 'retired');
  assert.equal(retiredPerm?.retainPermanently, true);
  assert.equal(retiredPerm?.cleanupAt, undefined);
  assert.equal(retiredPerm?.retainHours, undefined);
  assert.equal(retiredPerm?.actions.includes('cleanup'), false);
  assert.equal(retiredPerm?.actions.includes('updateSchedule'), true);

  await closeRuntimeStorage(opened);

  // Backwards compatibility: rewrite db.json with legacy IDs (sqlite-v2-default / sqlite-v1-legacy)
  // and verify reopen loads cleanly and exposes canonical standard-sqlite-v*-001 names.
  const layoutPath = join(dataRoot, 'db', 'db.json');
  const rawLayout = JSON.parse(await readFile(layoutPath, 'utf8'));
  rawLayout.primaryStorageId = 'sqlite-v2-default';
  for (const inst of rawLayout.instances) {
    if (inst.id === 'standard-sqlite-v2-001') inst.id = 'sqlite-v2-default';
    if (inst.id === 'standard-sqlite-v1-001') inst.id = 'sqlite-v1-legacy';
    delete inst.type;
  }
  await writeFile(layoutPath, `${JSON.stringify(rawLayout, null, 2)}\n`);

  currentMs += 500 * HOUR_MS;
  const reopenedLegacy = await openRuntimeStorage({
    dataRoot,
    databasePath: legacyV1Path,
    exclusive: true,
    retirementReconcileIntervalMs: 0,
    installedPlugins: installed,
    storagePlugins: combinedPlugins,
    nowMs,
    now: nowIso,
  });
  t.after(() => closeRuntimeStorage(reopenedLegacy));

  const legacyList = await reopenedLegacy.controller.execute({ action: 'list' });
  const legacyV2 = legacyList.snapshot.instances.find((item) => item.id === 'sqlite-v2-default');
  const legacyV1 = legacyList.snapshot.instances.find((item) => item.id === 'sqlite-v1-legacy');
  assert.equal(legacyV2?.name, 'standard-sqlite-v2-001');
  assert.equal(legacyV2?.type, 'standard');
  assert.equal(legacyV1?.name, 'standard-sqlite-v1-001');
  assert.equal(legacyV1?.state, 'retired');
  assert.equal(legacyV1?.retainPermanently, true);
  await stat(legacyV1Path);

  // Creating another standard sqlite@2 allocates 002 (never colliding with legacy 001).
  const createdNext = await reopenedLegacy.controller.execute({
    action: 'create',
    operationId: 'op-create-next-v2',
    expectedRevision: legacyList.snapshot.configRevision,
    format: { format: 'sqlite', formatVersion: 2 },
    config: {},
  });
  const createdInstance = createdNext.snapshot.instances.find(
    (item) => item.id === 'standard-sqlite-v2-002',
  );
  assert.ok(createdInstance, 'expected new standard sqlite@2 to be allocated as 002');
  assert.equal(createdInstance.name, 'standard-sqlite-v2-002');
  assert.equal(createdInstance.type, 'standard');

  // Offline promotion of a peer with retainPermanently=true clears retainPermanently on the new primary.
  await closeRuntimeStorage(reopenedLegacy);
  const offlinePromoLayout = JSON.parse(await readFile(layoutPath, 'utf8'));
  offlinePromoLayout.pendingPrimaryStorageId = 'sqlite-v1-legacy';
  for (const inst of offlinePromoLayout.instances) {
    if (inst.id === 'sqlite-v1-legacy') {
      inst.state = 'active';
      inst.retainPermanently = true;
    }
  }
  await writeFile(layoutPath, `${JSON.stringify(offlinePromoLayout, null, 2)}\n`);
  const promotedOffline = await openRuntimeStorage({
    dataRoot,
    databasePath: legacyV1Path,
    exclusive: true,
    retirementReconcileIntervalMs: 0,
    installedPlugins: installed,
    storagePlugins: combinedPlugins,
    nowMs,
    now: nowIso,
  });
  t.after(() => closeRuntimeStorage(promotedOffline));
  const promotedList = await promotedOffline.controller.execute({ action: 'list' });
  assert.equal(promotedList.snapshot.primaryStorageId, 'sqlite-v1-legacy');
  const promotedV1 = promotedList.snapshot.instances.find((item) => item.id === 'sqlite-v1-legacy');
  assert.equal(promotedV1?.retainPermanently, undefined);
});

test('control-plane create and inspectInstance enforce instancesRoot path containment and reject symlinks or unsupported path keys', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'hh-runtime-storage-containment-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const dataRoot = join(root, 'data');
  const outsideDir = join(root, 'outside-secret');
  await mkdir(outsideDir, { recursive: true, mode: 0o700 });
  await writeFile(join(outsideDir, 'secret.sqlite'), 'not-storage', { mode: 0o600 });

  const installed = await createTestPluginCatalog(root);
  const opened = await openRuntimeStorage({
    dataRoot,
    exclusive: true,
    retirementReconcileIntervalMs: 0,
    installedPlugins: installed,
  });
  t.after(() => closeRuntimeStorage(opened));

  const instancesRoot = join(dataRoot, 'db', 'instances');
  const escapedLink = join(instancesRoot, 'escaped-link');
  const danglingLink = join(instancesRoot, 'dangling-link');
  const internalLink = join(instancesRoot, 'internal-link');
  const externalAliasToInstances = join(root, 'instances-alias');
  await symlink(outsideDir, escapedLink);
  await symlink(join(root, 'nonexistent-outside'), danglingLink);
  await symlink(join(instancesRoot, 'standard-sqlite-v2-001'), internalLink);
  await symlink(instancesRoot, externalAliasToInstances);

  const invalidConfigs = [
    { rootDir: outsideDir },
    { rootDir: instancesRoot },
    { rootDir: '../outside-secret' },
    { rootDir: escapedLink },
    { rootDir: danglingLink },
    { rootDir: internalLink },
    { rootDir: join(internalLink, 'nested') },
    { rootDir: join(externalAliasToInstances, 'via-external-alias') },
    { path: join(instancesRoot, 'via-path') },
    { databasePath: join(instancesRoot, 'via-db-path') },
  ];
  for (let i = 0; i < invalidConfigs.length; i++) {
    await assert.rejects(
      opened.controller.execute({
        action: 'create',
        operationId: `op-invalid-path-${i}`,
        expectedRevision: opened.storage.topology.configRevision,
        format: { format: 'sqlite', formatVersion: 2 },
        config: invalidConfigs[i],
      }),
      (err) => err?.code === 'invalid_request',
      `expected config #${i} to be rejected`,
    );
  }

  // Valid subdirectory strictly inside instancesRoot succeeds.
  const validPeerDir = join(instancesRoot, 'custom-peer-dir');
  const created = await opened.controller.execute({
    action: 'create',
    operationId: 'op-valid-contained-peer',
    expectedRevision: opened.storage.topology.configRevision,
    format: { format: 'sqlite', formatVersion: 2 },
    config: { rootDir: validPeerDir },
  });
  assert.ok(
    created.snapshot.instances.some(
      (item) => item.config?.rootDir === validPeerDir && item.state === 'provisioning',
    ),
  );
  await closeRuntimeStorage(opened);

  // Manually injecting an out-of-bounds sqlite@2 instance into db.json must not be inspected on startup.
  const layoutPath = join(dataRoot, 'db', 'db.json');
  const rawLayout = JSON.parse(await readFile(layoutPath, 'utf8'));
  rawLayout.instances.push({
    id: 'standard-sqlite-v2-999',
    type: 'standard',
    format: 'sqlite',
    formatVersion: 2,
    config: { rootDir: outsideDir },
    state: 'retired',
    owned: false,
    updatedAt: new Date().toISOString(),
  });
  await writeFile(layoutPath, `${JSON.stringify(rawLayout, null, 2)}\n`);

  const reopened = await openRuntimeStorage({
    dataRoot,
    exclusive: true,
    retirementReconcileIntervalMs: 0,
    installedPlugins: installed,
  });
  t.after(() => closeRuntimeStorage(reopened));
  const listed = (await reopened.controller.execute({ action: 'list' })).snapshot;
  const tampered = listed.instances.find((item) => item.id === 'standard-sqlite-v2-999');
  assert.ok(tampered);
  assert.equal(tampered.stats, undefined, 'out-of-bounds instance must never be inspected');
});

test('startup recovers crashed cleanupPending flags against persisted cleanupProof and refreshes proof only on trusted swap journal', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'hh-runtime-storage-recovery-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const dataRoot = join(root, 'data');
  const installed = await createTestPluginCatalog(root);
  const first = await openRuntimeStorage({
    dataRoot,
    exclusive: true,
    retirementReconcileIntervalMs: 0,
    installedPlugins: installed,
  });

  // Create & provision a second v2 instance so it gets an owned cleanupProof.
  const created = await first.controller.execute({
    action: 'create',
    operationId: 'op-create-v2-second',
    expectedRevision: first.storage.topology.configRevision,
    format: { format: 'sqlite', formatVersion: 2 },
    config: {},
  });
  const secondId = created.snapshot.instances.find((item) => item.state === 'provisioning')?.id;
  assert.ok(secondId);
  await closeRuntimeStorage(first);

  const second = await openRuntimeStorage({
    dataRoot,
    exclusive: true,
    retirementReconcileIntervalMs: 0,
    installedPlugins: installed,
  });
  const secondRec = second.storage.topology.getInstance(secondId);
  assert.equal(secondRec?.state, 'active');
  assert.ok(secondRec?.cleanupProof?.fileKey);

  // Immediately retire the second instance so it becomes 'retired' with cleanupProof.
  await second.controller.execute({
    action: 'retire',
    operationId: 'op-retire-second',
    expectedRevision: second.storage.topology.configRevision,
    targetId: secondId,
    delayed: false,
  });
  await closeRuntimeStorage(second);

  // Case 1: Simulate crash mid-cleanup where disk dir still exists and matches proof -> clears cleanupPending to 'retired'.
  const layoutPath = join(dataRoot, 'db', 'db.json');
  const layout1 = JSON.parse(await readFile(layoutPath, 'utf8'));
  const target1 = layout1.instances.find((item) => item.id === secondId);
  target1.cleanupPending = true;
  await writeFile(layoutPath, `${JSON.stringify(layout1, null, 2)}\n`);

  const third = await openRuntimeStorage({
    dataRoot,
    exclusive: true,
    retirementReconcileIntervalMs: 0,
    installedPlugins: installed,
  });
  const recAfterMatch = third.storage.topology.getInstance(secondId);
  assert.equal(recAfterMatch?.state, 'retired');
  assert.equal(recAfterMatch?.cleanupPending, undefined);
  assert.equal(recAfterMatch?.cleanupBlockedReason, undefined);
  await closeRuntimeStorage(third);

  // Case 2: Simulate crash mid-cleanup after atomic rename to `.cleanup-*` staging sibling.
  // Recovery must finish deleting the matching staged sibling before advancing to 'cleaned'.
  const stagedSibling = join(
    dirname(target1.cleanupProof.targetPath),
    '.cleanup-crashed-recovery-dir',
  );
  await rename(target1.cleanupProof.targetPath, stagedSibling);
  const layout2 = JSON.parse(await readFile(layoutPath, 'utf8'));
  const target2 = layout2.instances.find((item) => item.id === secondId);
  target2.cleanupPending = true;
  await writeFile(layoutPath, `${JSON.stringify(layout2, null, 2)}\n`);

  const fourth = await openRuntimeStorage({
    dataRoot,
    exclusive: true,
    retirementReconcileIntervalMs: 0,
    installedPlugins: installed,
  });
  t.after(() => closeRuntimeStorage(fourth));
  const recAfterDeleted = fourth.storage.topology.getInstance(secondId);
  assert.equal(recAfterDeleted?.state, 'cleaned');
  assert.equal(recAfterDeleted?.cleanupPending, undefined);
  await assert.rejects(() => stat(stagedSibling), { code: 'ENOENT' });
});

test('startup self-heals stale reboot file_key_mismatch on legacy <dev>:<ino> proof and allows cleanup', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'hh-runtime-storage-reboot-heal-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const dataRoot = join(root, 'data');
  const legacyDbPath = join(dataRoot, 'db', 'pa.sqlite');
  const legacy = await openSqliteStorage({
    dataRoot,
    databasePath: legacyDbPath,
    exclusive: true,
  });
  await legacy.close();
  const installed = await createTestPluginCatalog(root);

  const migrated = await openRuntimeStorage({
    dataRoot,
    databasePath: legacyDbPath,
    exclusive: true,
    retirementReconcileIntervalMs: 0,
    installedPlugins: installed,
  });
  await closeRuntimeStorage(migrated);

  // Case A: Future cleanupAt — startup self-heals stale reboot `file_key_mismatch` while keeping
  // state 'retired', and manual cleanup succeeds once retention expires.
  const layoutPath = join(dataRoot, 'db', 'db.json');
  const rawLayout = JSON.parse(await readFile(layoutPath, 'utf8'));
  const v1 = rawLayout.instances.find((item) => item.id === 'standard-sqlite-v1-001');
  assert.ok(v1?.cleanupProof?.targetPath);
  const identity = await identifyPrivatePath(v1.cleanupProof.targetPath);
  assert.ok(identity.inode);
  v1.cleanupProof.fileKey = `99999999:${identity.inode}`;
  v1.cleanupBlockedReason = 'file_key_mismatch';
  v1.cleanupAt = Date.now() + 60 * 60 * 1000;
  await writeFile(layoutPath, `${JSON.stringify(rawLayout, null, 2)}\n`);

  const reopened = await openRuntimeStorage({
    dataRoot,
    databasePath: legacyDbPath,
    exclusive: true,
    retirementReconcileIntervalMs: 0,
    installedPlugins: installed,
  });

  const healed = reopened.storage.topology.getInstance('standard-sqlite-v1-001');
  assert.equal(healed?.state, 'retired');
  assert.equal(healed?.cleanupBlockedReason, undefined);
  await closeRuntimeStorage(reopened);

  // Case B: Past-due cleanupAt with stale `file_key_mismatch` — startup self-heals AND auto-cleans
  // pa.sqlite cleanly without manual intervention.
  const dueLayout = JSON.parse(await readFile(layoutPath, 'utf8'));
  const dueV1 = dueLayout.instances.find((item) => item.id === 'standard-sqlite-v1-001');
  dueV1.cleanupProof.fileKey = `88888888:${identity.inode}`;
  dueV1.cleanupBlockedReason = 'file_key_mismatch';
  dueV1.cleanupAt = Date.now() - 60_000;
  await writeFile(layoutPath, `${JSON.stringify(dueLayout, null, 2)}\n`);

  const autoCleaned = await openRuntimeStorage({
    dataRoot,
    databasePath: legacyDbPath,
    exclusive: true,
    retirementReconcileIntervalMs: 0,
    installedPlugins: installed,
  });
  t.after(() => closeRuntimeStorage(autoCleaned));

  const cleanedRec = autoCleaned.storage.topology.getInstance('standard-sqlite-v1-001');
  assert.equal(cleanedRec?.state, 'cleaned');
  assert.equal(cleanedRec?.cleanupBlockedReason, undefined);
  await assert.rejects(() => stat(legacyDbPath), { code: 'ENOENT' });
});
