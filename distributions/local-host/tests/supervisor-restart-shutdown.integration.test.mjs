import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { configurationRestartExitCode } from '@hi-harness/runtime-service/launch-control';
import { superviseRuntime } from '../dist/supervisor.js';

test('superviseRuntime force-kills a worker stuck after hh.shuttingDown and starts the replacement worker', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'hh-supervisor-restart-timeout-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const stateFile = join(root, 'worker-runs.json');
  const mockWorkerPath = join(root, 'mock-worker.mjs');
  const mockMonitorPath = join(root, 'mock-monitor.mjs');

  await writeFile(
    mockMonitorPath,
    `process.send?.({ type: 'hh.monitoring.ready' });
setInterval(() => {}, 1000).unref();
process.on('disconnect', () => process.exit(0));
`,
  );

  // Run 1: waits 300ms (> shutdownTimeoutMs) BEFORE signaling hh.shuttingDown to prove
  // the timer is NOT armed while waiting for active turns; then sends hh.shuttingDown
  // with configurationRestartExitCode and hangs forever.
  // Run 2: starts normally, sends hh.ready, and exits 0.
  await writeFile(
    mockWorkerPath,
    `import { readFile, writeFile } from 'node:fs/promises';
import { once } from 'node:events';

const stateFile = ${JSON.stringify(stateFile)};
const restartCode = ${JSON.stringify(configurationRestartExitCode)};

async function appendRun(entry) {
  let runs = [];
  try {
    runs = JSON.parse(await readFile(stateFile, 'utf8'));
  } catch {}
  runs.push(entry);
  await writeFile(stateFile, JSON.stringify(runs, null, 2));
  return runs.length;
}

const [launchMsg] = await once(process, 'message');
if (launchMsg?.type !== 'hh.launch') process.exit(2);

let existingRuns = [];
try {
  existingRuns = JSON.parse(await readFile(stateFile, 'utf8'));
} catch {}
const runNumber = existingRuns.length + 1;

process.send({
  type: 'hh.ready',
  ready: {
    url: 'http://127.0.0.1:4318',
    dataRoot: ${JSON.stringify(root)},
    canRestart: true,
    storageControlAvailable: true,
  },
});

if (runNumber === 1) {
  await new Promise((r) => setTimeout(r, 300));
  await appendRun({ runNumber, reachedShuttingDown: true });
  process.send({ type: 'hh.shuttingDown', exitCode: restartCode });
  // Simulate a hung shutdown hook that never resolves.
  setInterval(() => {}, 10_000);
} else {
  await appendRun({ runNumber, reachedShuttingDown: false });
  await new Promise((r) => setTimeout(r, 30));
  process.exit(0);
}
`,
  );

  let readyCount = 0;
  const startedAt = Date.now();
  const exitCode = await superviseRuntime({
    entry: mockWorkerPath,
    directory: root,
    resources: root,
    setup: false,
    shutdownTimeoutMs: 180,
    monitoringWorker: { entry: pathToFileURL(mockMonitorPath), signalsReady: true },
    prepare: async () => ({
      warnings: [],
      input: {
        file: {},
        directory: root,
        resources: root,
        env: { HH_CONFIG: join(root, 'hh.json') },
        memoryEnvironment: {},
      },
      ready: async () => {
        readyCount += 1;
      },
    }),
  });

  const elapsedMs = Date.now() - startedAt;
  assert.equal(exitCode, 0);
  assert.equal(readyCount, 2);
  assert.ok(elapsedMs < 4000, `expected forced restart to complete quickly, took ${elapsedMs}ms`);

  const runs = JSON.parse(await readFile(stateFile, 'utf8'));
  assert.equal(runs.length, 2);
  assert.equal(runs[0].reachedShuttingDown, true);
  assert.equal(runs[1].runNumber, 2);
});
