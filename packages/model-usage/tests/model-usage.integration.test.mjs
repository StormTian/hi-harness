import { testDirectory } from '../../../tests/support/test-directory.mjs';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  computeAgentDirName,
  openSqliteStorage,
} from '../../../plugins/storage/sqlite/dist/index.js';
import { openLegacyV1Fixture } from '../../../tests/support/legacy-v1-fixture.mjs';
import { createModelUsageService } from '@hi-harness/model-usage';

const context = {
  scope: { tenantId: 'tenant', accountId: 'alice', agentId: 'agent' },
  principalId: 'alice',
  requestId: 'request',
  traceId: 'trace',
};
const query = { startDate: '2026-11-11', endDate: '2026-11-17', utcOffsetMinutes: 480 };
const identity = (id, scenario = 'main_chat') => ({
  id,
  scenario,
  sessionId: 'session',
  title: 'Synthetic session',
  model: 'model-a',
  occurredAt: '2026-11-17T00:00:00.000Z',
});
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'hh-model-usage-'));
  let storage = await openSqliteStorage({ dataRoot: root });
  const errors = [];
  const create = () =>
    createModelUsageService({
      store: storage.stats.usage,
      prompts: storage.stats.prompts,
      onError: (e) => errors.push(e),
    });
  let usage = create();
  t.after(async () => {
    await storage.close();
    await rm(root, { recursive: true, force: true });
  });
  return {
    get usage() {
      return usage;
    },
    storage,
    errors,
    async restart() {
      await storage.close();
      storage = await openSqliteStorage({ dataRoot: root });
      usage = create();
    },
  };
}

test('cumulative snapshots replace, replays are ignored, models remain attributed and rows survive restart', async (t) => {
  const f = await fixture(t);
  await f.usage.record(context, { ...identity('run'), sequence: 1 });
  await f.usage.record(context, {
    ...identity('run'),
    sequence: 2,
    usage: { inputTokens: 100, outputTokens: 10, cachedInputTokens: 50 },
  });
  await f.usage.record(context, {
    ...identity('run'),
    sequence: 3,
    usage: { inputTokens: 200, outputTokens: 20, cachedInputTokens: 100 },
  });
  await f.usage.record(context, {
    ...identity('run'),
    sequence: 2,
    usage: { inputTokens: 900, outputTokens: 90 },
  });
  await f.usage.record(context, { ...identity('run'), sequence: 4 });
  await f.usage.record(context, {
    ...identity('next'),
    model: 'model-b',
    sequence: 1,
    usage: { inputTokens: 10, outputTokens: 2 },
  });
  await f.restart();
  const report = await f.usage.report(context, query);
  assert.equal(report.totals.calls, 2);
  assert.equal(report.totals.totalTokens, 232);
  assert.equal(report.totals.cacheHitRate, 0.5);
  assert.deepEqual(report.groups.map((g) => g.model).sort(), ['model-a', 'model-b']);
  assert.equal(report.days.length, 7);
  assert.equal(report.days[0].scenarios[0].totals.totalTokens, null);
  assert.equal(f.errors.length, 0);
});

test('tenant/account/agent isolation and local calendar boundaries are applied before aggregation', async (t) => {
  const f = await fixture(t);
  for (const field of ['tenantId', 'accountId', 'agentId']) {
    const other = { ...context, scope: { ...context.scope, [field]: 'other' } };
    await f.usage.record(other, {
      ...identity('scope'),
      sequence: 1,
      usage: { inputTokens: 999, outputTokens: 0 },
    });
  }
  await f.usage.record(context, {
    ...identity('before'),
    occurredAt: '2026-11-16T15:59:59.999Z',
    sequence: 1,
    usage: { inputTokens: 10, outputTokens: 0 },
  });
  await f.usage.record(context, {
    ...identity('start'),
    occurredAt: '2026-11-16T16:00:00.000Z',
    sequence: 1,
    usage: { inputTokens: 20, outputTokens: 0 },
  });
  await f.usage.record(context, {
    ...identity('end'),
    occurredAt: '2026-11-17T16:00:00.000Z',
    sequence: 1,
    usage: { inputTokens: 30, outputTokens: 0 },
  });
  assert.equal(
    (await f.usage.report(context, { ...query, startDate: '2026-11-17' })).totals.totalTokens,
    20,
  );
  await assert.rejects(f.usage.report(context, { ...query, startDate: '2026-02-30' }), {
    code: 'invalid_request',
  });
  await assert.rejects(f.usage.report(context, { ...query, endDate: '2028-11-17' }), {
    code: 'invalid_request',
  });
  await assert.rejects(f.usage.report(context, { ...query, utcOffsetMinutes: 999 }), {
    code: 'invalid_request',
  });
});

test('v29 migration preserves historical counts and marks their unsupported source unknown', async (t) => {
  const root = await testDirectory('hh-usage-source-upgrade-');
  let storage = await openLegacyV1Fixture({ dataRoot: root });
  const path = storage.databasePath;
  const usage = createModelUsageService({
    store: storage.stats.usage,
    onError: assert.fail,
  });
  await usage.record(context, {
    ...identity('historical'),
    sequence: 1,
    usage: { inputTokens: 10, outputTokens: 2 },
  });
  await storage.close();
  const old = new DatabaseSync(path);
  old.exec(
    'DROP TABLE local_guest_spaces; DROP INDEX records_followup_conversation; DROP INDEX records_followup_status; DROP INDEX model_usage_account_source_time; ALTER TABLE model_usage DROP COLUMN source; DROP TABLE prompt_captures; DROP TABLE prompt_capture_enabled; DROP TABLE account_avatars; DELETE FROM schema_migrations WHERE version>=30; PRAGMA user_version=29;',
  );
  old.close();
  storage = await openLegacyV1Fixture({ dataRoot: root });
  t.after(() => storage.close());
  const upgraded = createModelUsageService({
    store: storage.stats.usage,
    onError: assert.fail,
  });
  assert.equal(storage.schemaVersion, 38);
  assert.equal(
    (await upgraded.report(context, { ...query, source: 'unknown' })).totals.totalTokens,
    12,
  );
  assert.equal(
    (await upgraded.report(context, { ...query, source: 'background' })).totals.calls,
    0,
  );
});

test('prompt retention rejects older requests, bounds disk rows, and isolates the principal across restart', async (t) => {
  const f = await fixture(t);
  const { usage } = f;
  await usage.settings(context, true);
  await usage.capturePrompt(
    context,
    'before',
    'hh_input',
    () => {
      throw Error('old prompt materialized');
    },
    new Date(Date.now() - 1000).toISOString(),
  );
  await usage.capturePrompt(context, 'oversized', 'hh_input', () => ({
    instruction: 'a'.repeat(262145),
  }));
  for (let i = 0; i < 201; i++) {
    await usage.capturePrompt(context, 'run:' + i, 'hh_input', () => ({ instruction: String(i) }));
  }
  const mainDbPath = join(
    f.storage.databasePath,
    'agents',
    computeAgentDirName(context.scope),
    'pa-main.sqlite',
  );
  const mainDb = new DatabaseSync(mainDbPath, { readOnly: true });
  let ids;
  try {
    ids = mainDb.prepare('SELECT id, observation_id FROM prompt_captures ORDER BY rowid').all();
  } finally {
    mainDb.close();
  }
  assert.equal(ids.length, 200);
  assert.equal(ids[0].observation_id, 'run:1');
  const id = ids.at(-1).id;
  await f.restart();
  assert.equal((await f.usage.settings(context)).enabled, true);
  assert.equal((await f.usage.prompt(context, id)).content.instruction, '200');
  await assert.rejects(f.usage.prompt({ ...context, principalId: 'other' }, id), {
    code: 'not_found',
  });
  await f.usage.settings(context, false);
  await f.usage.capturePrompt(context, 'after', 'hh_input', () => {
    throw Error('disabled prompt materialized');
  });
  assert.deepEqual(f.errors, []);
});
