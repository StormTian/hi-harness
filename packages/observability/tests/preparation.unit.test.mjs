import { strict as assert } from 'node:assert';
import test from 'node:test';
import {
  createPreparationTiming,
  observePreparation,
  observePreparationSync,
  observeSqliteQueue,
} from '@hi-harness/observability';

test('base compiler reports concurrent work, counts and event loop time while waiting', async () => {
  const timing = createPreparationTiming();
  const gate = Promise.withResolvers();
  const result = timing.run(() =>
    observePreparation('context.compile_base', () => {
      assert.equal(
        observePreparationSync('compile.select_messages', () => 7, { messages: 8 }),
        7,
      );
      return observePreparation('compile.queued_messages', () => gate.promise, { queued: 5 });
    }),
  );
  const pending = timing.describe(performance.now());
  assert.match(pending, /select_messages@\+\d+ms=\d+ms\(完成\)\[messages=8\]/);
  assert.match(pending, /queued_messages@\+\d+ms=\d+ms\(等待中\)\[queued=5\]/);
  assert.match(pending, /active=\d+ms idle=\d+ms/);
  gate.resolve('done');
  assert.equal(await result, 'done');
  assert.match(timing.describe(performance.now()), /queued_messages@\+\d+ms=\d+ms\(完成\)/);
});

test('prompt timings keep the in-flight step when normal and prompt timing slots are full', async () => {
  const timing = createPreparationTiming();
  const gate = Promise.withResolvers();
  const pending = timing.run(() => {
    for (let i = 0; i < 64; i++) observePreparationSync('setup', () => {});
    const work = observePreparation('prompt.hook.pending', () => gate.promise);
    for (let i = 0; i < 25; i++) observePreparationSync('prompt.hook.finished-' + i, () => {});
    return work;
  });
  const snapshot = timing.describe(performance.now());
  assert.match(snapshot, /prompt\.hook\.pending=\d+ms\(等待中\)/);
  assert.match(snapshot, /hook\.finished-24@\+\d+ms=\d+ms\(完成\)/);
  assert.doesNotMatch(snapshot, /hook\.finished-0@/);
  gate.resolve();
  await pending;
});

test('SQLite timings distinguish queued, executing and failed work in the owning preparation', async () => {
  const timing = createPreparationTiming();
  const other = createPreparationTiming();
  const previous = Promise.withResolvers();
  const executing = Promise.withResolvers();
  const next = timing.run(() => observeSqliteQueue(previous.promise, () => executing.promise));
  assert.match(timing.describe(performance.now()), /SQLite calls=1 .*waiting=1 running=0/);
  previous.resolve();
  await Promise.resolve();
  assert.match(timing.describe(performance.now()), /waiting=0 running=1/);
  executing.reject(Error('fixture'));
  await assert.rejects(next, /fixture/);
  assert.match(timing.describe(performance.now()), /waiting=0 running=0/);
  assert.doesNotMatch(other.describe(performance.now()), /SQLite/);
});
