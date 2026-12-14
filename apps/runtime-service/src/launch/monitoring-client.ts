import { monitorEventLoopDelay } from 'node:perf_hooks';
import type { RequestContext, RuntimeEvent } from '@hi-harness/contracts';
import type { RuntimeServiceDependencies } from '../api.js';

// Never await the monitoring process.
let outstanding = 0;
export function sendMonitoring(message: unknown): void {
  if (!process.connected || !process.send || outstanding >= 4) return;
  outstanding++;
  try {
    process.send({ type: 'hh.monitoring', message }, () => {
      outstanding--;
    });
  } catch {
    outstanding--;
  }
}
export function startRuntimeMonitoring() {
  let identityKey = '';
  let selectionKey = '';
  let pending: unknown[] = [];
  let dropped = 0;
  let flushTimer: ReturnType<typeof setTimeout> | undefined;
  const flush = () => {
    clearTimeout(flushTimer);
    flushTimer = undefined;
    if (pending.length) sendMonitoring({ kind: 'breadcrumbs', entries: pending, dropped });
    pending = [];
    dropped = 0;
  };
  const breadcrumb = (entry: Record<string, unknown>) => {
    if (!process.connected) return;
    if (pending.length >= 16) {
      pending.shift();
      dropped = Math.min(1_000_000, dropped + 1);
    }
    pending.push({ at: new Date().toISOString(), ...entry });
    if (!flushTimer) {
      flushTimer = setTimeout(flush, 2000);
      flushTimer.unref();
    }
  };
  let previousCpu = process.cpuUsage();
  let previousTime = performance.now();
  const lag = monitorEventLoopDelay({ resolution: 50 });
  lag.enable();
  const sample = () => {
    const cpu = process.cpuUsage();
    const now = performance.now();
    const memory = process.memoryUsage();
    sendMonitoring({
      kind: 'sample',
      at: new Date().toISOString(),
      pid: process.pid,
      uptimeSeconds: process.uptime(),
      cpuPercent:
        (cpu.user - previousCpu.user + cpu.system - previousCpu.system) /
        ((now - previousTime) * 10),
      rssBytes: memory.rss,
      heapBytes: memory.heapUsed,
      eventLoopMaxMs: Number.isFinite(lag.max) ? lag.max / 1e6 : 0,
    });
    previousCpu = cpu;
    previousTime = now;
    lag.reset();
  };
  sample();
  const timer = setInterval(sample, 15_000);
  timer.unref();
  return {
    run(context: RequestContext, runId: string, event: RuntimeEvent) {
      if (!['started', 'tool_started', 'tool_completed', 'terminal'].includes(event.type)) return;
      breadcrumb({
        source: 'execution',
        scope: context.scope,
        runId,
        nativeRunId: event.nativeRunId,
        phase: event.type,
        ...(event.type === 'terminal'
          ? { state: event.state, failureReason: event.failureReason }
          : {}),
        ...(event.type === 'tool_started' ? { tool: event.name } : {}),
      });
    },
    activity(
      context: RequestContext,
      event: Parameters<
        NonNullable<NonNullable<RuntimeServiceDependencies['monitoring']>['activity']>
      >[1],
    ) {
      breadcrumb({ source: 'activity', scope: context.scope, ...event });
    },
    selection(context: RequestContext, runtime: string) {
      const key = JSON.stringify([context.scope, context.principalId, runtime]);
      if (key === selectionKey) return;
      selectionKey = key;
      sendMonitoring({ kind: 'runtime_selection', context, runtime });
    },
    identify(context: RequestContext) {
      const key = JSON.stringify([context.scope, context.principalId]);
      if (key !== identityKey) {
        flush();
        identityKey = key;
        selectionKey = '';
        sendMonitoring({ kind: 'identity', context });
      }
    },
    close() {
      flush();
      clearInterval(timer);
      lag.disable();
    },
  };
}
