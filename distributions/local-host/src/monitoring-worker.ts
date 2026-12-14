import { createHash } from 'node:crypto';
import { promisify } from 'node:util';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { crashLogTail, nativeCrashDetails, nodeCrashDetails } from './crash-details.js';
import { breadcrumbBatchSchema, breadcrumbSchema, createRecentBreadcrumbs } from './breadcrumbs.js';
import { z } from 'zod';
import {
  fileModifiedAt,
  listRegularFiles,
  readLocalConfigText,
  removeDirectory,
  writePrivateTextFile,
} from '@hi-harness/fs';
import { reportOwnerSchema as scopeSchema, sameReportOwner } from './diagnostic-handoff.js';
import { createMonitoringOutbox } from './monitoring-outbox.js';
export { createMonitoringOutbox } from './monitoring-outbox.js';

const command = promisify(execFile);
const day = 86_400_000;
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const originOSSchema = z.object({
  release: z.string(),
  arch: z.string(),
  name: z.string().optional(),
  version: z.string().optional(),
});

const runtimeSchema = z.object({
  id: z.string().uuid(),
  pid: z.number().int().positive(),
  startedAt: z.string().datetime(),
  diagnosticFile: z
    .string()
    .regex(/^runtime-[a-f0-9-]{36}\.json$/)
    .optional(),
  endedAt: z.string().datetime().optional(),
  code: z.number().int().nullable().optional(),
  signal: z.string().max(30).nullable().optional(),
  expected: z.boolean().optional(),
});
const sampleSchema = z.object({
  at: z.string().datetime(),
  pid: z.number().int().positive(),
  uptimeSeconds: z.number().nonnegative(),
  cpuPercent: z.number().finite().nonnegative(),
  rssBytes: z.number().nonnegative(),
  heapBytes: z.number().nonnegative(),
  eventLoopMaxMs: z.number().nonnegative(),
});
const contextSchema = z.object({
  build: z.unknown(),
  swiftPid: z.number().int().positive(),
  updatedAt: z.string().datetime(),
  runtime: runtimeSchema,
  selectedRuntime: z.string().max(128).default(''),
  owner: scopeSchema.optional(),
  serviceUrl: z.string().optional(),
  os: originOSSchema.optional(),
  logs: z.unknown(),
  breadcrumbs: z
    .object({
      entries: z.array(breadcrumbSchema).max(64),
      view: breadcrumbSchema.optional(),
      dropped: z.number().nonnegative(),
      bytes: z
        .number()
        .nonnegative()
        .max(32 * 1024),
    })
    .refine((value) => Buffer.byteLength(JSON.stringify(value)) <= 32 * 1024)
    .optional(),
  executionContext: z
    .array(
      z.object({
        at: z.string().datetime(),
        scope: scopeSchema.shape.scope,
        runId: z.string().max(128),
        nativeRunId: z.string().max(128).optional(),
        phase: z.string().max(40),
        state: z.string().max(40).optional(),
        tool: z.string().max(128).optional(),
        failureReason: z.string().max(100).optional(),
      }),
    )
    .max(16)
    .default([]),
  recentResources: z.array(sampleSchema).max(20),
  nativeResources: z
    .array(z.record(z.string(), z.union([z.string(), z.number().finite()])))
    .max(10),
});
type CrashContext = z.infer<typeof contextSchema>;

export type { DiagnosticBacklog } from './monitoring-outbox.js';
export { reportOwnerSchema, sameReportOwner } from './diagnostic-handoff.js';
export async function runMonitoringWorker(
  openBacklog?: import('./monitoring-outbox.js').OpenDiagnosticBacklog,
) {
  const [directory, resources, swiftPidText] = process.argv.slice(2);
  if (!directory || !resources || !/^[0-9]+$/.test(swiftPidText ?? ''))
    throw new Error('monitoring_arguments_required');
  const swiftPid = Number(swiftPidText);
  const outbox = await createMonitoringOutbox(directory, {
    ...(openBacklog ? { openBacklog } : {}),
    onOwnerChange() {
      breadcrumbs.clear();
      executionContext.length = 0;
      selectedRuntime = '';
      logs = [];
    },
  });
  const build = JSON.parse(
    (await readLocalConfigText(join(resources, 'build-info.json'), { optional: true })) ?? 'null',
  );
  const contextDirectory = join(directory, 'monitoring', 'crash-context');
  const nodeDirectory = join(directory, 'monitoring', 'node-reports');
  const contexts = new Map<string, CrashContext>();
  let runtime: z.infer<typeof runtimeSchema> | undefined;
  let runtimeCrashQueued = false;
  let selectedRuntime = '';
  let logs: unknown = [];
  const samples: z.infer<typeof sampleSchema>[] = [];
  const nativeSamples: Record<string, string | number>[] = [];
  const executionContext: CrashContext['executionContext'] = [];
  const breadcrumbs = createRecentBreadcrumbs();
  let chain = Promise.resolve();
  let waiting = 0;
  const safe = (run: () => Promise<unknown>, critical = false) => {
    if (!critical && waiting >= 8) {
      outbox.state.dropped++;
      return;
    }
    waiting++;
    chain = chain
      .then(run)
      .then(
        () => {},
        () => {
          outbox.state.dropped++;
        },
      )
      .finally(() => {
        waiting--;
      });
  };
  async function saveContext() {
    if (!runtime) return;
    const snapshot: CrashContext = {
      build,
      swiftPid,
      updatedAt: new Date().toISOString(),
      runtime,
      owner: outbox.state.identity,
      ...(outbox.state.serviceUrl ? { serviceUrl: outbox.state.serviceUrl } : {}),
      os: outbox.os,
      selectedRuntime,
      logs,
      breadcrumbs: breadcrumbs.snapshot(),
      executionContext: [...executionContext],
      recentResources: [...samples],
      nativeResources: [...nativeSamples],
    };
    contexts.set(runtime.id, snapshot);
    const expired = [...contexts.values()]
      .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))
      .slice(10);
    for (const saved of expired) {
      contexts.delete(saved.runtime.id);
      await removeDirectory(join(contextDirectory, 'runtime-' + saved.runtime.id + '.json'));
    }
    await writePrivateTextFile(
      join(contextDirectory, 'runtime-' + runtime.id + '.json'),
      JSON.stringify(snapshot),
    );
  }
  async function nodeDetails(snapshot: CrashContext) {
    if (!snapshot.runtime.diagnosticFile) return { diagnosticStatus: 'not_enabled' };
    try {
      const text = await readLocalConfigText(join(nodeDirectory, snapshot.runtime.diagnosticFile), {
        optional: true,
        maxBytes: 4 * 1024 * 1024,
      });
      if (!text)
        return {
          diagnosticStatus:
            'not_generated; external signals and SIGKILL may have no Node diagnostic stack',
        };
      const raw = JSON.parse(text);
      if (raw?.header?.processId !== snapshot.runtime.pid)
        return { diagnosticStatus: 'process_identity_mismatch' };
      return { diagnosticStatus: 'available', nodeReport: nodeCrashDetails(raw) };
    } catch {
      return { diagnosticStatus: 'unreadable_or_exceeds_4_MiB' };
    }
  }
  async function captureRuntime(snapshot: CrashContext) {
    const details = await nodeDetails(snapshot);
    const id = await outbox.capture(
      'runtime_exit',
      {
        build: snapshot.build,
        process: snapshot.runtime,
        selectedRuntime: snapshot.selectedRuntime,
        swiftPid: snapshot.swiftPid,
        logs: snapshot.logs,
        breadcrumbs: snapshot.breadcrumbs,
        executionContext: snapshot.executionContext,
        recentResources: snapshot.recentResources,
        nativeResources: snapshot.nativeResources,
        ...details,
      },
      snapshot.owner ?? null,
      'runtime:' + snapshot.runtime.id,
      Date.parse(snapshot.runtime.endedAt ?? snapshot.updatedAt),
      snapshot.serviceUrl ?? null,
      snapshot.os ?? { release: '', arch: '' },
    );
    if (id && details.nodeReport && snapshot.runtime.diagnosticFile)
      await removeDirectory(join(nodeDirectory, snapshot.runtime.diagnosticFile));
    return id;
  }
  async function capturePerformance(source: 'runtime' | 'owned_processes') {
    await outbox.capture(
      'performance_incident',
      {
        build,
        source,
        swiftPid,
        runtime,
        logs,
        breadcrumbs: breadcrumbs.snapshot(),
        executionContext: [...executionContext],
        recentResources: [...samples],
        nativeResources: [...nativeSamples],
        thresholds: { cpuPercent: 90, rssBytes: 1024 ** 3, eventLoopMaxMs: 2000 },
      },
      undefined,
      'performance:' + source + ':' + Math.floor(Date.now() / 300_000),
    );
  }
  process.on('message', (raw: unknown) => {
    if (!raw || typeof raw !== 'object') return;
    const value = raw as Record<string, unknown>;
    if (value.kind === 'diagnostic_service' && typeof value.url === 'string') {
      void outbox.setLocalService(value.url).catch(() => {
        outbox.state.dropped++;
      });
    } else if (value.kind === 'diagnostic_session') {
      const parsed = z
        .union([
          z.strictObject({
            kind: z.literal('diagnostic_session'),
            url: z.url(),
            agentId: z.string().min(1),
            token: z.string().min(1),
          }),
          z.strictObject({ kind: z.literal('diagnostic_session'), url: z.url() }),
        ])
        .safeParse(value);
      if (!parsed.success) return;
      const connection = parsed.data;
      void outbox
        .setSession(
          connection.url,
          'agentId' in connection ? connection.agentId : undefined,
          'token' in connection ? connection.token : undefined,
        )
        .then(() => outbox.pump())
        .catch(() => {
          outbox.state.dropped++;
        });
    } else if (value.kind === 'identity')
      safe(async () => {
        const next = scopeSchema.safeParse(value.context);
        if (!next.success) return;
        await outbox.identify(next.data);
      });
    else if (value.kind === 'runtime_selection') {
      const parsed = z
        .object({ context: scopeSchema, runtime: z.string().max(128) })
        .safeParse(value);
      if (!parsed.success) return;
      safe(async () => {
        const owner = outbox.state.identity;
        if (!owner || !sameReportOwner(owner, parsed.data.context)) return;
        selectedRuntime = parsed.data.runtime;
        await saveContext();
      });
    } else if (value.kind === 'breadcrumbs') {
      const batch = breadcrumbBatchSchema.safeParse(value);
      if (!batch.success) return;
      safe(async () => {
        breadcrumbs.discard(batch.data.dropped);
        for (const entry of batch.data.entries) {
          const owner = outbox.state.identity;
          if (entry.scope && owner && JSON.stringify(entry.scope) !== JSON.stringify(owner.scope))
            continue;
          breadcrumbs.add(entry);
          if (entry.source === 'execution') {
            const parsed = contextSchema.shape.executionContext.unwrap().element.safeParse(entry);
            if (parsed.success) {
              executionContext.push(parsed.data);
              if (executionContext.length > 16) executionContext.shift();
            }
          }
        }
      });
    } else if (value.kind === 'runtime_context') {
      safe(async () => {
        if (runtime?.id === value.id)
          logs = crashLogTail(typeof value.stderrTail === 'string' ? value.stderrTail : '');
      });
    } else if (value.kind === 'sample') {
      const parsed = sampleSchema.safeParse(value);
      if (parsed.success) {
        safe(async () => {
          samples.push(parsed.data);
          if (samples.length > 20) samples.shift();
          const recent = samples.slice(-4);
          if (
            recent.length === 4 &&
            recent.every(
              (s) => s.cpuPercent > 90 || s.rssBytes > 1024 ** 3 || s.eventLoopMaxMs > 2000,
            )
          )
            await capturePerformance('runtime');
        });
      }
    } else if (value.kind === 'runtime_started') {
      safe(async () => {
        runtime = runtimeSchema.parse(value);
        logs = [];
        samples.length = 0;
        nativeSamples.length = 0;
        await saveContext();
      }, true);
    } else if (value.kind === 'runtime_stopped') {
      safe(async () => {
        const stopped = runtimeSchema.parse(value);
        if (runtime?.id !== stopped.id) return;
        runtime = stopped;
        logs = crashLogTail(typeof value.stderrTail === 'string' ? value.stderrTail : '');
        await saveContext();
        if (!stopped.expected && (stopped.signal || stopped.code !== 0))
          runtimeCrashQueued = Boolean(await captureRuntime(contexts.get(stopped.id)!));
      }, true);
    } else if (
      value.kind === 'native_incident' &&
      ['renderer_crash', 'web_content_process_terminated'].includes(String(value.code))
    ) {
      safe(() =>
        outbox.capture(
          'native_incident',
          {
            build,
            code: value.code,
            selectedRuntime,
            message: String(value.message ?? '').slice(0, 1000),
            stack: String(value.stack ?? '').slice(0, 4000),
            swiftPid,
            runtime,
            recentResources: samples.slice(-4),
            nativeResources: nativeSamples.slice(-2),
            executionContext: [...executionContext],
            breadcrumbs: breadcrumbs.snapshot(),
          },
          undefined,
          String(value.code) + ':' + Math.floor(Date.now() / 300_000),
        ),
      );
    }
  });
  safe(async () => {
    for (const name of (await listRegularFiles(contextDirectory)).filter((n) =>
      /^runtime-[a-f0-9-]{36}\.json$/.test(n),
    )) {
      const text = await readLocalConfigText(join(contextDirectory, name), {
        maxBytes: 1024 * 1024,
      });
      const parsed = contextSchema.safeParse(JSON.parse(text!));
      if (parsed.success) contexts.set(parsed.data.runtime.id, parsed.data);
    }
    const sorted = [...contexts.values()].sort(
      (a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt),
    );
    for (const [i, saved] of sorted.entries()) {
      if (i >= 10 || Date.parse(saved.updatedAt) < Date.now() - 7 * day) {
        contexts.delete(saved.runtime.id);
        await removeDirectory(join(contextDirectory, 'runtime-' + saved.runtime.id + '.json'));
      } else if ((await nodeDetails(saved)).nodeReport) {
        await captureRuntime(saved);
      }
    }
    for (const name of await listRegularFiles(nodeDirectory)) {
      if (!/^runtime-[a-f0-9-]{36}\.json$/.test(name)) continue;
      const changed = await fileModifiedAt(join(nodeDirectory, name));
      if (changed && changed.getTime() < Date.now() - 7 * day)
        await removeDirectory(join(nodeDirectory, name));
    }
    // Only hi harness's own native reports; never collect unrelated Node or other applications' crashes.
    if (typeof build?.bundleIdentifier !== 'string') return;
    const path = join(homedir(), 'Library/Logs/DiagnosticReports');
    for (const name of (await listRegularFiles(path))
      .filter((n) => /^HHCollector[-_].*\.ips$/.test(n))
      .slice(-10)) {
      const text = await readLocalConfigText(join(path, name), { maxBytes: 4 * 1024 * 1024 });
      const first = text!.indexOf('\n');
      const header = JSON.parse(text!.slice(0, first));
      const capturedAt = Date.parse(header.timestamp);
      if (
        header.bundleID !== build.bundleIdentifier ||
        !Number.isFinite(capturedAt) ||
        capturedAt < Date.now() - 7 * day
      )
        continue;
      const crash = JSON.parse(text!.slice(first + 1));
      const saved = sorted.find(
        (c) =>
          c.swiftPid === crash.pid &&
          capturedAt >= Date.parse(c.runtime.startedAt) - 1000 &&
          capturedAt <= Date.parse(c.updatedAt) + 120_000,
      );
      await outbox.capture(
        'native_crash',
        {
          build: saved?.build ?? null,
          collectorBuild: build,
          selectedRuntime: saved?.selectedRuntime ?? '',
          report: {
            incidentId: header.incident_id,
            appVersion: header.app_version,
            buildVersion: header.build_version,
          },
          crash: nativeCrashDetails(crash),
          contextStatus: saved ? 'matched_process_and_time' : 'no_matching_local_context',
          runtime: saved?.runtime,
          logs: saved?.logs,
          executionContext: saved?.executionContext,
          breadcrumbs: saved?.breadcrumbs,
          recentResources: saved?.recentResources,
          nativeResources: saved?.nativeResources,
        },
        saved?.owner ?? null,
        'ips:' + digest(header),
        capturedAt,
        saved?.serviceUrl ?? null,
        saved?.os ?? { release: '', arch: '' },
      );
    }
  });
  const sampleNative = async () => {
    const result = await command('/bin/ps', ['-axo', 'pid=,ppid=,pcpu=,rss=,comm='], {
      timeout: 2000,
      maxBuffer: 1024 * 1024,
    });
    const processes = result.stdout.split('\n').flatMap((line) => {
      const match = /^\s*(\d+)\s+(\d+)\s+([0-9.]+)\s+(\d+)\s+(.+)$/.exec(line);
      return match
        ? [
            {
              pid: Number(match[1]),
              parent: Number(match[2]),
              cpu: Number(match[3]),
              rss: Number(match[4]) * 1024,
              command: match[5]!,
            },
          ]
        : [];
    });
    const owned = new Set([swiftPid]);
    for (let pass = 0; pass < 8; pass++)
      for (const p of processes) if (owned.has(p.parent)) owned.add(p.pid);
    const self = new Set([process.pid]);
    for (let pass = 0; pass < 8; pass++)
      for (const p of processes) if (self.has(p.parent)) self.add(p.pid);
    const values: Record<string, string | number> = { at: new Date().toISOString() };
    for (const p of processes) {
      if (!owned.has(p.pid) || self.has(p.pid)) continue;
      const group =
        p.pid === swiftPid
          ? 'swift'
          : /codex/.test(p.command)
            ? 'codex'
            : /node/.test(p.command)
              ? 'node'
              : 'ownedTools';
      values[group + 'CpuPercent'] = Number(values[group + 'CpuPercent'] ?? 0) + p.cpu;
      values[group + 'RssBytes'] = Number(values[group + 'RssBytes'] ?? 0) + p.rss;
    }
    nativeSamples.push(values);
    if (nativeSamples.length > 10) nativeSamples.shift();
    await saveContext();
    const recent = nativeSamples.slice(-2);
    if (
      recent.length === 2 &&
      recent.every((s) =>
        Object.entries(s).some(
          ([key, value]) =>
            typeof value === 'number' &&
            ((key.endsWith('CpuPercent') && value > 90) ||
              (key.endsWith('RssBytes') && value > 1024 ** 3)),
        ),
      )
    )
      await capturePerformance('owned_processes');
  };
  safe(sampleNative);
  const nativeTimer = setInterval(() => safe(sampleNative), 30_000);
  const timer = setInterval(() => {
    void outbox.pump().catch(() => {});
  }, 30_000);
  process.on('disconnect', () => {
    clearInterval(timer);
    clearInterval(nativeTimer);
    safe(saveContext, true);
    // 在已有退出窗口内尝试交接，尚未收到回执的报告留待下次启动。
    void chain
      .then(() => (runtimeCrashQueued ? outbox.pump() : undefined))
      .finally(() => process.exit(0));
    setTimeout(() => process.exit(0), 2000).unref();
  });
  if (process.connected) process.send?.({ type: 'hh.monitoring.ready' }, () => {});
  void outbox.pump().catch(() => {});
}
if (process.argv[1] === fileURLToPath(import.meta.url))
  void runMonitoringWorker().catch(() => (process.exitCode = 1));
