import { Worker, parentPort } from 'node:worker_threads';
import { randomUUID } from 'node:crypto';
import {
  ChannelError,
  type ChannelErrorCode,
  type ChannelSyncContext,
  type ChannelSyncStatus,
} from '@hi-harness/contracts';

type Failure = { message: string; code?: ChannelErrorCode; syntax?: true };
type Message =
  | { type: 'run'; runId: number; input: unknown }
  | { type: 'cancel'; runId: number }
  | { type: 'started'; runId: number }
  | { type: 'progress'; runId: number; phase: string; counts?: Record<string, number> }
  | { type: 'request'; runId: number; id: number; operation: string; input: unknown }
  | { type: 'commit'; runId: number; id: number; input: unknown }
  | { type: 'reply'; runId: number; id: number; value?: unknown; error?: Failure }
  | { type: 'done'; runId: number; error?: Failure };

const failure = (error: unknown): Failure => ({
  message: error instanceof Error ? error.message : 'channel_worker_failed',
  ...(error instanceof ChannelError ? { code: error.code } : {}),
  ...(error instanceof SyntaxError ? { syntax: true as const } : {}),
});
const fromFailure = (error: Failure) =>
  error.code
    ? new ChannelError(error.code)
    : error.syntax
      ? new SyntaxError(error.message)
      : new Error(error.message);

export interface ChannelWorkerContext {
  signal: AbortSignal;
  progress: ChannelSyncContext['progress'];
  request(operation: string, input?: unknown): Promise<unknown>;
  commit(input: unknown): Promise<unknown>;
}

export interface ChannelWorker {
  /** The plugin owns cadence and input; the SDK owns dispatch and recovery. */
  start(
    schedule: {
      intervalMs: number;
      timing: 'from-start' | 'after-completion';
      input(): unknown;
    },
    context: ChannelSyncContext,
  ): void;
  /** Joins the current periodic attempt, or starts one immediately. */
  sync(): Promise<void>;
  run(input: unknown, run: ChannelSyncContext): Promise<void>;
  /** Stops the execution thread. Late parent writes cannot hold recovery open. */
  terminate(): Promise<void>;
  close(): Promise<void>;
}

/** One reusable execution thread for one collector. Storage and publication stay with its owner. */
export function createChannelWorker(options: {
  url: URL;
  timeoutMs?: number;
  reportSyncStatus?(status: ChannelSyncStatus, kind: 'poll' | 'background'): void;
  request?(operation: string, input: unknown, run: ChannelSyncContext): Promise<unknown>;
  commit?(input: unknown, run: ChannelSyncContext): Promise<unknown>;
}): ChannelWorker {
  const timeoutMs = options.timeoutMs ?? Infinity;
  if (!(timeoutMs > 0)) throw new Error('invalid_channel_worker_timeout');
  type Run = {
    id: number;
    thread?: Worker;
    context: ChannelSyncContext;
    abort: AbortController;
    kind: 'poll' | 'background';
    status: ChannelSyncStatus;
    startedAt: number;
    lastProgressAt: number;
    cancelledAt?: number;
    accepting: boolean;
    commits: Set<Promise<unknown>>;
    resolve(): void;
    reject(error: unknown): void;
    cancel(): void;
    finishing: boolean;
    error?: unknown;
  };
  let thread: Worker | undefined;
  const active = new Map<number, Run>();
  let terminating: Promise<void> | undefined;
  let sequence = 0;
  let closed = false;
  let schedule: Parameters<ChannelWorker['start']>[0] | undefined;
  let scheduleContext: ChannelSyncContext | undefined;
  let poll: Promise<void> | undefined;
  let nextDueAt = Infinity;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let lastSuccessAt: string | undefined;

  function report(run: Run, patch: Partial<ChannelSyncStatus>) {
    run.status = { ...run.status, ...patch };
    try {
      options.reportSyncStatus?.(run.status, run.kind);
    } catch {
      // Observability must never prevent cancellation or settlement. Do not log
      // arbitrary callback errors, which can contain source response bodies.
      process.emitWarning('Channel worker status callback failed', {
        code: 'channel_worker_status_report_failed',
        detail: JSON.stringify({ groupId: run.context.groupId, runId: run.status.runId }),
      });
    }
  }
  function settle(run: Run, error?: unknown) {
    if (!active.delete(run.id)) return;
    run.accepting = false;
    run.context.signal.removeEventListener('abort', run.cancel);
    const failure = run.error ?? error;
    run.abort.abort(failure);
    const endedAt = new Date().toISOString();
    if (failure === undefined) {
      if (run.kind === 'poll') lastSuccessAt = endedAt;
      report(run, { state: 'succeeded', endedAt, lastSuccessAt: endedAt });
      run.resolve();
    } else {
      const code =
        failure instanceof ChannelError
          ? failure.code
          : failure instanceof Error
            ? failure.name
            : 'unknown';
      report(run, {
        state: run.context.signal.aborted
          ? 'cancelled'
          : run.status.state === 'running'
            ? 'failed'
            : run.status.state,
        endedAt,
        error: run.status.error ?? code,
        lastFailure: run.status.lastFailure ?? {
          runId: run.status.runId,
          phase: run.status.phase,
          at: endedAt,
          error: code,
        },
      });
      run.reject(failure);
    }
  }
  function finish(run: Run, error?: unknown) {
    run.error ??= error;
    if (run.finishing) return;
    run.finishing = true;
    run.accepting = false;
    // A normal child awaits writes before done. Keep any remaining writes under
    // the same watchdog; forced termination settles the run without awaiting them.
    void Promise.allSettled(run.commits).then((results) => {
      if (terminating && run.thread) return;
      const rejected = results.find((result) => result.status === 'rejected');
      settle(run, rejected?.status === 'rejected' ? rejected.reason : undefined);
    });
  }
  function terminate(error: unknown = new ChannelError('unavailable')): Promise<void> {
    if (terminating) return terminating;
    const previous = thread;
    if (!previous) return Promise.resolve();
    const runs = [...active.values()].filter((run) => run.thread === previous);
    for (const run of runs) {
      run.accepting = false;
      run.error ??= error;
      run.abort.abort(error);
    }
    // Only actual thread exit gates replacement. Parent callbacks may finish late;
    // their aborted run signal fences checkpoint/state writes and their results are consumed.
    const exited = previous.terminate().then(() => {
      if (thread === previous) thread = undefined;
      for (const run of runs) settle(run, error);
      terminating = undefined;
    });
    const recoveryStartedAt = Math.min(
      performance.now(),
      ...runs.map((run) => run.cancelledAt ?? performance.now()),
    );
    let deadline: ReturnType<typeof setTimeout>;
    terminating = Promise.race([
      exited,
      new Promise<void>((_, reject) => {
        deadline = setTimeout(
          () => {
            const failure = new Error('channel_worker_termination_timeout');
            for (const run of runs) {
              report(run, { error: failure.message });
              settle(run, failure);
            }
            reject(failure);
          },
          Math.max(0, 30_000 - (performance.now() - recoveryStartedAt)),
        );
      }),
    ]).finally(() => clearTimeout(deadline));
    // If native thread exit exceeds the budget, attempts fail visibly instead of
    // waiting forever. Only the eventual exit clears the gate: never overlap threads.
    return terminating;
  }
  function spawn(): Worker {
    const current = new Worker(options.url);
    current.on('message', (message: Message) => {
      const run = active.get(message.runId);
      if (!run || run.thread !== current) return;
      if (message.type === 'done') {
        finish(run, run.error ?? (message.error ? fromFailure(message.error) : undefined));
        return;
      }
      if (!run.accepting) return;
      if (message.type === 'started' || message.type === 'progress') {
        const phase = message.type === 'started' ? 'started' : message.phase;
        const counts = message.type === 'progress' ? message.counts : undefined;
        run.lastProgressAt = performance.now();
        report(run, {
          phase,
          lastProgressAt: new Date().toISOString(),
          ...(counts ? { counts } : {}),
        });
        run.context.progress(phase, counts);
        return;
      }
      if (message.type !== 'request' && message.type !== 'commit') return;
      const context: ChannelSyncContext = {
        groupId: run.context.groupId,
        signal: run.abort.signal,
        progress(phase, counts) {
          run.abort.signal.throwIfAborted();
          run.lastProgressAt = performance.now();
          report(run, {
            phase,
            lastProgressAt: new Date().toISOString(),
            ...(counts ? { counts } : {}),
          });
          run.context.progress(phase, counts);
        },
      };
      const work = Promise.resolve().then(() => {
        run.abort.signal.throwIfAborted();
        if (message.type === 'commit') {
          if (!options.commit) throw new Error('channel_worker_commit_unsupported');
          return options.commit(message.input, context);
        }
        if (!options.request) throw new Error('channel_worker_request_unsupported');
        return options.request(message.operation, message.input, context);
      });
      if (message.type === 'commit') run.commits.add(work);
      const reply = (result: { value?: unknown; error?: Failure }) => {
        if (active.get(run.id) === run && run.accepting)
          current.postMessage({ type: 'reply', runId: run.id, id: message.id, ...result });
      };
      void work.then(
        (value) => reply({ value }),
        (error) => reply({ error: failure(error) }),
      );
      if (message.type === 'commit')
        void work.finally(() => run.commits.delete(work)).catch(() => {});
    });
    current.on('error', (error) => {
      if (thread === current) void terminate(error).catch(() => {});
    });
    current.on('exit', () => {
      if (thread === current) void terminate().catch(() => {});
    });
    return current;
  }
  function dispatch(
    input: () => unknown,
    context: ChannelSyncContext,
    kind: Run['kind'],
  ): Promise<void> {
    if (closed) return Promise.reject(new ChannelError('not_connected'));
    if (context.signal.aborted) return Promise.reject(context.signal.reason);
    return new Promise<void>((resolve, reject) => {
      const now = performance.now();
      const run: Run = {
        id: ++sequence,
        context,
        kind,
        abort: new AbortController(),
        accepting: true,
        commits: new Set(),
        resolve,
        reject,
        finishing: false,
        startedAt: now,
        lastProgressAt: now,
        status: {
          groupId: context.groupId,
          runId: randomUUID(),
          state: 'running',
          phase: 'starting',
          startedAt: new Date().toISOString(),
          lastProgressAt: new Date().toISOString(),
          ...(kind === 'poll' && lastSuccessAt ? { lastSuccessAt } : {}),
        },
        cancel() {
          run.accepting = false;
          run.cancelledAt ??= performance.now();
          run.error ??= context.signal.reason ?? new Error('channel_collection_cancelled');
          run.abort.abort(run.error);
          if (run.thread) run.thread.postMessage({ type: 'cancel', runId: run.id });
          else finish(run, run.error);
        },
      };
      active.set(run.id, run);
      context.signal.addEventListener('abort', run.cancel, { once: true });
      report(run, {});
      // Registration precedes every potentially failing or waiting startup step.
      void (async () => {
        if (terminating) await terminating;
        if (!active.has(run.id) || run.abort.signal.aborted) return;
        run.thread = thread ??= spawn();
        run.thread.postMessage({ type: 'run', runId: run.id, input: input() });
      })().catch((error) => finish(run, error));
    });
  }
  function arm() {
    clearTimeout(timer);
    if (closed || !schedule || scheduleContext!.signal.aborted) return;
    timer = setTimeout(
      () => {
        void worker.sync().catch(() => {});
      },
      Math.max(0, nextDueAt - performance.now()),
    );
    timer.unref();
  }
  const watchdog = setInterval(() => {
    const now = performance.now();
    for (const run of active.values()) {
      if (run.cancelledAt !== undefined) {
        if (now - run.cancelledAt >= 5000 && run.status.state !== 'cancel_stuck') {
          report(run, { state: 'cancel_stuck' });
          void terminate(run.error).catch(() => {});
        }
      } else if (now - run.startedAt >= timeoutMs || now - run.lastProgressAt >= 90_000) {
        const error =
          now - run.startedAt >= timeoutMs ? 'deadline_exceeded' : 'no_progress_timeout';
        report(run, {
          state: 'stalled',
          error,
          lastFailure: {
            runId: run.status.runId,
            phase: run.status.phase,
            at: new Date().toISOString(),
            error,
          },
        });
        run.error = new Error(error);
        run.cancel();
      }
    }
    if (!poll && schedule && !scheduleContext!.signal.aborted && now >= nextDueAt)
      void worker.sync().catch(() => {});
  }, 1000);
  watchdog.unref();
  const stop = () => {
    void worker.close().catch(() => {});
  };
  const worker: ChannelWorker = {
    start(value, context) {
      if (schedule || closed || !Number.isFinite(value.intervalMs) || value.intervalMs <= 0)
        throw new Error('invalid_channel_worker_schedule');
      context.signal.throwIfAborted();
      schedule = value;
      scheduleContext = context;
      context.signal.addEventListener('abort', stop, { once: true });
      nextDueAt = performance.now();
      arm();
    },
    sync() {
      if (poll) return poll;
      if (!schedule || !scheduleContext) return Promise.reject(new ChannelError('not_connected'));
      clearTimeout(timer);
      const startedAt = performance.now();
      poll = dispatch(schedule.input, scheduleContext, 'poll').finally(() => {
        poll = undefined;
        nextDueAt =
          schedule!.timing === 'from-start'
            ? startedAt + schedule!.intervalMs
            : performance.now() + schedule!.intervalMs;
        arm();
      });
      return poll;
    },
    run: (input, context) => dispatch(() => input, context, 'background'),
    terminate,
    async close() {
      closed = true;
      clearTimeout(timer);
      clearInterval(watchdog);
      scheduleContext?.signal.removeEventListener('abort', stop);
      for (const run of active.values()) run.cancel();
      await terminate(new ChannelError('not_connected'));
      for (const run of active.values()) settle(run, new ChannelError('not_connected'));
    },
  };
  return worker;
}

/** Called only by the trusted collector entry module, never by a product request. */
export function serveChannelWorker(
  collect: (input: unknown, context: ChannelWorkerContext) => Promise<void>,
): void {
  const port = parentPort;
  if (!port) throw new Error('channel_worker_requires_thread');
  const active = new Map<
    number,
    {
      id: number;
      abort: AbortController;
      pending: Map<number, { resolve(value: unknown): void; reject(error: unknown): void }>;
    }
  >();
  let sequence = 0;
  port.on('message', (message: Message) => {
    if (message.type === 'run') {
      const run = { id: message.runId, abort: new AbortController(), pending: new Map() };
      active.set(run.id, run);
      port.postMessage({ type: 'started', runId: run.id });
      const call = (
        request:
          | { type: 'request'; operation: string; input: unknown }
          | { type: 'commit'; input: unknown },
      ) => {
        run.abort.signal.throwIfAborted();
        const id = ++sequence;
        return new Promise<unknown>((resolve, reject) => {
          run.pending.set(id, { resolve, reject });
          port.postMessage({ ...request, runId: run.id, id });
        });
      };
      const done = (error?: unknown) => {
        for (const pending of run.pending.values())
          pending.reject(new Error('channel_worker_run_ended'));
        run.pending.clear();
        active.delete(run.id);
        port.postMessage({
          type: 'done',
          runId: run.id,
          ...(error === undefined ? {} : { error: failure(error) }),
        });
      };
      void Promise.resolve()
        .then(() =>
          collect(message.input, {
            signal: run.abort.signal,
            progress(phase, counts) {
              run.abort.signal.throwIfAborted();
              port.postMessage({ type: 'progress', runId: run.id, phase, counts });
            },
            request: (operation, input) => call({ type: 'request', operation, input }),
            commit: (input) => call({ type: 'commit', input }),
          }),
        )
        .then(
          () => done(),
          (error) => done(error),
        );
    } else {
      const run = active.get(message.runId);
      if (!run) return;
      if (message.type === 'cancel') {
        run.abort.abort(new Error('channel_collection_cancelled'));
        for (const pending of run.pending.values()) pending.reject(run.abort.signal.reason);
        run.pending.clear();
      } else if (message.type === 'reply') {
        const pending = run.pending.get(message.id);
        run.pending.delete(message.id);
        if (message.error) pending?.reject(fromFailure(message.error));
        else pending?.resolve(message.value);
      }
    }
  });
}
