import { fork, spawn } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { createLogger } from '@hi-harness/observability';
import { prepareAgentWorkspace } from '@hi-harness/fs';
import { join } from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';
import { z } from 'zod';
import {
  databaseBusyExitCode,
  configurationRestartExitCode,
  embeddingRestartExitCode,
  storageRestartExitCode,
  storageDesktopRestartExitCode,
  storageStartupTimeoutExitCode,
  runtimeMigrationStartupTimeoutMs,
  isRuntimeStartupMigrationProgress,
  isStorageStartupOperationId,
  type RuntimeLaunchInput,
  type RuntimeReady,
  type RuntimeStartupMigrationProgress,
  type RuntimeStartupState,
} from '@hi-harness/runtime-service/launch-control';
import { breadcrumbBatchSchema } from './breadcrumbs.js';
import type { prepareLocalLaunch } from './launch.js';

// Keep the deadline outside the Runtime: synchronous SQLite/plugin work can block its event loop.
const shutdownMs = 10_000;
const databaseWaitMs = 12_000;
const isRestartExitCode = (value: unknown): value is number =>
  value === configurationRestartExitCode ||
  value === embeddingRestartExitCode ||
  value === storageRestartExitCode ||
  value === storageDesktopRestartExitCode;
export type DesktopMonitorWorker = URL | { entry: URL; signalsReady: true };
export async function superviseRuntime(options: {
  entry: string;
  directory: string;
  resources: string;
  setup: boolean;
  storageStartupOperationId?: string | undefined;
  startedAt?: number | undefined;
  monitoringWorker?: DesktopMonitorWorker | undefined;
  migrationStartupTimeoutMs?: number | undefined;
  shutdownTimeoutMs?: number | undefined;
  prepare(setup: boolean): ReturnType<typeof prepareLocalLaunch>;
  publishStartup?(state: Omit<RuntimeStartupState, 'nonce' | 'hostPid'>): Promise<void>;
}): Promise<number> {
  const { entry, directory, resources, monitoringWorker } = options;
  const log = createLogger('desktop-supervisor');
  let reports: string | undefined;
  process.umask(0o077);
  try {
    reports = join(directory, 'monitoring', 'node-reports');
    await prepareAgentWorkspace(reports);
  } catch {
    reports = undefined;
    log.warn('monitoring.crash_directory_unavailable');
  }
  const monitor = fork(
    (monitoringWorker instanceof URL ? monitoringWorker : monitoringWorker?.entry) ??
      new URL('./monitoring-worker.js', import.meta.url),
    [directory, resources, String(process.ppid)],
    { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] },
  );
  const monitorReady =
    monitor && !(monitoringWorker instanceof URL)
      ? new Promise<void>((resolve) => {
          monitor.on('message', (value: unknown) => {
            if (
              value &&
              typeof value === 'object' &&
              'type' in value &&
              value.type === 'hh.monitoring.ready'
            )
              resolve();
          });
        })
      : Promise.resolve();
  let pendingMonitor = 0;
  const report = (message: unknown, control = false) => {
    if (!monitor?.connected || (!control && pendingMonitor >= 8)) return;
    pendingMonitor++;
    try {
      monitor.send(message as import('node:child_process').Serializable, () => {
        pendingMonitor--;
      });
    } catch {
      pendingMonitor--;
    }
  };
  monitor?.on('error', () => {
    /* Optional telemetry never owns Runtime availability. */
  });
  let child: ReturnType<typeof spawn> | undefined;
  let setup = options.setup;
  let promoting = false;
  let stopping = false;
  let forced = false;
  let deadline: ReturnType<typeof setTimeout> | undefined;
  const sessionStorageControlToken = randomBytes(32).toString('hex');
  let pendingStorageStartupOperationId: string | undefined = options.storageStartupOperationId;
  let recoveringStorageOperationId: string | undefined;
  let launchStartedAt = options.startedAt ?? Date.now();
  let interruptStartup: ((attemptId?: string) => void) | undefined;
  const migrationTimeoutMs = options.migrationStartupTimeoutMs ?? runtimeMigrationStartupTimeoutMs;
  const effectiveShutdownMs = options.shutdownTimeoutMs ?? shutdownMs;
  const killGroup = (pid: number) => {
    try {
      process.kill(process.platform === 'win32' ? pid : -pid, 'SIGKILL');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
    }
  };
  const stop = () => {
    if (stopping) return;
    stopping = true;
    interruptStartup?.();
    log.info('runtime.shutdown_requested');
    child?.stdin?.end();
    deadline = setTimeout(() => {
      if (child?.pid && child.exitCode === null && child.signalCode === null) {
        forced = true;
        log.error('runtime.shutdown_forced', { timeoutMs: effectiveShutdownMs });
        killGroup(child.pid);
      }
    }, effectiveShutdownMs);
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
  process.stdin.once('end', stop);
  const commands = createInterface({ input: process.stdin, crlfDelay: Infinity });
  commands.on('line', (line) => {
    if (stopping || line.length > 8192) return;
    void (async () => {
      if (line.startsWith('hh.diagnostic-session ')) {
        const { url, agentId, token } = JSON.parse(line.slice('hh.diagnostic-session '.length));
        report({ kind: 'diagnostic_session', url, agentId, token }, true);
        return;
      }
      const value = JSON.parse(line);
      const target = child;
      if (value?.kind === 'finish_first_setup' && setup && !promoting && target?.stdin) {
        promoting = true;
        log.info('desktop.setup_worker_draining');
        target.stdin.end();
        deadline = setTimeout(() => {
          if (target.pid && target.exitCode === null && target.signalCode === null)
            killGroup(target.pid);
        }, effectiveShutdownMs);
      } else if (value?.kind === 'finish_onboarding' && target?.connected) {
        target.send({ type: 'hh.finishOnboarding' }, () => {});
      } else if (value?.kind === 'apply_codex_account' && target?.connected) {
        target.send({ type: 'hh.restart' }, () => {});
      } else if (value?.kind === 'apply_embedding_settings' && target?.connected) {
        target.send({ type: 'hh.applyEmbedding' }, () => {});
      } else if (value?.kind === 'apply_storage_primary' && !setup && target?.connected) {
        const operationId = value.storageStartupOperationId;
        if (operationId !== undefined && !isStorageStartupOperationId(operationId)) return;
        target.send(
          {
            type: 'hh.applyStoragePrimary',
            ...(operationId ? { storageStartupOperationId: operationId } : {}),
            ...(operationId === undefined && value.relaunchDesktop === true
              ? { relaunchDesktop: true }
              : {}),
          },
          () => {},
        );
      } else if (value?.kind === 'abort_startup' && typeof value.attemptId === 'string') {
        interruptStartup?.(value.attemptId);
      } else if (breadcrumbBatchSchema.safeParse(value).success) {
        report(value);
      } else if (
        z
          .object({
            kind: z.literal('native_incident'),
            code: z.string().max(100),
            message: z.string().max(1000),
            stack: z.string().max(4000).optional(),
          })
          .safeParse(value).success
      ) {
        report(value);
      }
    })().catch(() => log.warn('runtime.invalid_control_message'));
  });
  process.stdin.resume();
  let expires = Date.now() + databaseWaitMs;
  const env = { ...process.env };
  try {
    while (!stopping) {
      const id = randomUUID();
      const attemptStartedAt = launchStartedAt;
      const operationId = pendingStorageStartupOperationId;
      const recoveryOperationId = recoveringStorageOperationId;
      let timedOut = false;
      let workerPid: number | undefined;
      let interruptPrepare!: () => void;
      const interrupted = new Promise<undefined>((resolve) => {
        interruptPrepare = () => resolve(undefined);
      });
      const abortAttempt = () => {
        if (timedOut || stopping) return;
        timedOut = true;
        if (
          workerPid &&
          child?.pid === workerPid &&
          child.exitCode === null &&
          child.signalCode === null
        ) {
          killGroup(workerPid);
        }
        interruptPrepare();
      };
      interruptStartup = (requested) => {
        if (requested === id) abortAttempt();
        else if (requested === undefined) interruptPrepare();
      };
      const baseStartupState: Omit<RuntimeStartupState, 'nonce' | 'hostPid'> = {
        attemptId: id,
        startedAt: attemptStartedAt,
        ...(operationId ? { storageStartupOperationId: operationId } : {}),
        ...(recoveryOperationId ? { recoveringStorageOperationId: recoveryOperationId } : {}),
      };
      const launch = await Promise.race([
        Promise.resolve(options.publishStartup?.(baseStartupState)).then(() =>
          timedOut || stopping ? undefined : options.prepare(setup),
        ),
        interrupted,
      ]);
      if (!launch || timedOut || stopping) {
        interruptStartup = undefined;
        return timedOut ? storageStartupTimeoutExitCode : 0;
      }
      for (const warning of launch.warnings)
        log.warn('desktop.feature_unavailable', { reason: warning });
      const startedAt = new Date(attemptStartedAt).toISOString();
      const diagnosticFile = 'runtime-' + id + '.json';
      let stderrTail = '';
      let pendingLine = '';
      const remember = (line: string) => {
        if (line.includes('"event":"http.request"')) return;
        if (line.length > 16 * 1024) line = '[Oversized log line omitted]';
        stderrTail += line + '\n';
        if (stderrTail.length > 64 * 1024) {
          stderrTail = stderrTail.slice(-64 * 1024);
          stderrTail = stderrTail.slice(stderrTail.indexOf('\n') + 1);
        }
      };
      // A private process group contains only this Runtime and the native processes it launches.
      child = spawn(
        process.execPath,
        [
          ...(reports
            ? [
                '--report-on-fatalerror',
                '--report-uncaught-exception',
                '--report-exclude-env',
                '--report-exclude-network',
                '--report-compact',
                '--report-directory=' + reports,
                '--report-filename=' + diagnosticFile,
              ]
            : []),
          entry,
          '--supervised',
        ],
        {
          env: { ...env, HH_CONFIG: launch.input.env.HH_CONFIG },
          detached: process.platform !== 'win32',
          windowsHide: true,
          stdio: ['pipe', 'inherit', 'pipe', 'ipc'],
        },
      );
      const launchInput: RuntimeLaunchInput = {
        ...launch.input,
        ...(!setup
          ? {
              storageControlToken: launch.input.storageControlToken ?? sessionStorageControlToken,
            }
          : {}),
        ...(operationId ? { storageStartupOperationId: operationId } : {}),
      };
      log.info('desktop.startup_phase', {
        phase: 'worker_spawn',
        supervisorElapsedMs: Math.round(process.uptime() * 1000),
      });
      child.stderr?.on('data', (chunk: Buffer) => {
        process.stderr.write(chunk);
        pendingLine += chunk.toString('utf8');
        const lines = pendingLine.split('\n');
        pendingLine = lines.pop()!.slice(-128 * 1024);
        for (const line of lines) remember(line);
      });
      report(
        {
          kind: 'runtime_started',
          id,
          pid: child.pid,
          startedAt,
          diagnosticFile: reports ? diagnosticFile : undefined,
        },
        true,
      );
      const contextTimer = monitor
        ? setInterval(() => report({ kind: 'runtime_context', id, stderrTail }), 15_000)
        : undefined;
      const worker = child;
      workerPid = worker.pid;
      let readiness: Promise<void> | undefined;
      let migration: RuntimeStartupMigrationProgress | undefined;
      let migrationPhaseStartedAt: number | undefined;
      let lastProgress = 0;
      let startupPublication = Promise.resolve();
      const publishStartup = (progress?: RuntimeStartupMigrationProgress) => {
        if (!options.publishStartup || !workerPid) return startupPublication;
        const state: Omit<RuntimeStartupState, 'nonce' | 'hostPid'> = {
          ...baseStartupState,
          workerPid,
          ...(progress && migrationPhaseStartedAt !== undefined
            ? { migration: progress, migrationPhaseStartedAt }
            : {}),
        };
        startupPublication = startupPublication.then(() => options.publishStartup!(state));
        return startupPublication;
      };
      const startupPublicationFailed = () => {
        log.error('desktop.startup_publication_failed');
        worker.stdin?.end();
      };
      void publishStartup()
        .then(() => {
          if (worker.connected && !stopping && !timedOut) {
            worker.send({ type: 'hh.launch', input: launchInput }, () => {});
          }
        })
        .catch(startupPublicationFailed);
      let migrationDeadlineTimer: ReturnType<typeof setTimeout> | undefined;
      let restartShutdownTimer: ReturnType<typeof setTimeout> | undefined;
      let forcedRestartCode: number | undefined;
      const clearMigrationTimer = () => {
        if (migrationDeadlineTimer !== undefined) {
          clearTimeout(migrationDeadlineTimer);
          migrationDeadlineTimer = undefined;
        }
      };
      const clearRestartShutdownTimer = () => {
        if (restartShutdownTimer !== undefined) {
          clearTimeout(restartShutdownTimer);
          restartShutdownTimer = undefined;
        }
      };
      const acknowledgeStartupMigration = () => {
        clearMigrationTimer();
        const remainingMs = migrationTimeoutMs;
        const deadlineAt = Date.now() + remainingMs;
        migrationDeadlineTimer = setTimeout(() => {
          if (worker.pid && worker.exitCode === null && worker.signalCode === null) {
            timedOut = true;
            log.error('runtime.startup_migration_timed_out', { timeoutMs: remainingMs });
            killGroup(worker.pid);
          }
        }, remainingMs);
        if (worker.connected && !stopping && !timedOut) {
          worker.send(
            { type: 'hh.startupMigrationAcknowledged', deadlineAt, remainingMs },
            () => {},
          );
        }
      };
      child.on('message', (value: unknown) => {
        if (!value || typeof value !== 'object' || !('type' in value)) return;
        if (
          !stopping &&
          !timedOut &&
          !readiness &&
          (value.type === 'hh.startupMigrationStarted' ||
            value.type === 'hh.startupMigrationProgress') &&
          'progress' in value &&
          isRuntimeStartupMigrationProgress(value.progress)
        ) {
          const progress = value.progress;
          log.info('runtime.startup_migration_progress', {
            phase: progress.phase,
            ...(progress.completed !== undefined ? { completed: progress.completed } : {}),
            ...(progress.total !== undefined ? { total: progress.total } : {}),
          });
          if (value.type === 'hh.startupMigrationStarted' || !migration) {
            migration = progress;
            migrationPhaseStartedAt = Date.now();
            lastProgress = performance.now();
            void publishStartup(progress)
              .then(() => {
                acknowledgeStartupMigration();
              })
              .catch(startupPublicationFailed);
          } else {
            const phaseChanged = migration.phase !== progress.phase;
            if (phaseChanged) migrationPhaseStartedAt = Date.now();
            if (phaseChanged || performance.now() - lastProgress >= 250) {
              lastProgress = performance.now();
              void publishStartup(progress).catch(startupPublicationFailed);
            }
            migration = progress;
            acknowledgeStartupMigration();
          }
          return;
        }
        if (value.type === 'hh.storageRestartReady') {
          if (
            'storageStartupOperationId' in value &&
            isStorageStartupOperationId(value.storageStartupOperationId)
          ) {
            pendingStorageStartupOperationId = value.storageStartupOperationId;
          }
          return;
        }
        if (
          value.type === 'hh.shuttingDown' &&
          !stopping &&
          !timedOut &&
          !setup &&
          'exitCode' in value &&
          isRestartExitCode(value.exitCode)
        ) {
          const restartCode = value.exitCode;
          if (restartShutdownTimer === undefined) {
            restartShutdownTimer = setTimeout(() => {
              restartShutdownTimer = undefined;
              if (
                stopping ||
                timedOut ||
                !worker.pid ||
                worker.exitCode !== null ||
                worker.signalCode !== null
              )
                return;
              forcedRestartCode = restartCode;
              log.error('runtime.restart_shutdown_forced', {
                timeoutMs: effectiveShutdownMs,
                exitCode: restartCode,
              });
              killGroup(worker.pid);
            }, effectiveShutdownMs);
          }
          return;
        }
        if (
          value.type === 'hh.ready' &&
          'ready' in value &&
          worker.pid &&
          !stopping &&
          !timedOut &&
          !readiness
        ) {
          clearMigrationTimer();
          pendingStorageStartupOperationId = undefined;
          recoveringStorageOperationId = undefined;
          const ready = value.ready as RuntimeReady;
          report({ kind: 'diagnostic_service', url: ready.url }, true);
          readiness = startupPublication
            .then(() =>
              !stopping && !timedOut && workerPid ? launch.ready(ready, workerPid) : undefined,
            )
            .then(() => {
              interruptStartup = undefined;
            })
            .catch(() => {
              log.error('desktop.ready_publication_failed');
              worker.stdin?.end();
            });
          return;
        }
        if (
          value &&
          typeof value === 'object' &&
          'type' in value &&
          value.type === 'hh.monitoring' &&
          'message' in value
        )
          report(
            value.message,
            value.message !== null &&
              typeof value.message === 'object' &&
              'kind' in value.message &&
              value.message.kind === 'diagnostic_service',
          );
      });
      const [code, signal] = (await once(child, 'exit').finally(() => {
        clearMigrationTimer();
        clearRestartShutdownTimer();
        interruptStartup = undefined;
      })) as [number | null, string | null];
      const publications = Promise.allSettled([readiness, startupPublication]);
      const settled = timedOut
        ? await Promise.race([publications.then(() => true), delay(250, false)])
        : (await publications, true);
      clearInterval(contextTimer);
      if (child.pid && process.platform !== 'win32') killGroup(child.pid);
      if (child.stderr && !child.stderr.readableEnded)
        await Promise.race([once(child.stderr, 'end'), delay(100)]);
      if (pendingLine) remember(pendingLine);
      const effectiveRestartCode = isRestartExitCode(code) ? code : forcedRestartCode;
      const restarting = !setup && effectiveRestartCode !== undefined;
      report(
        {
          kind: 'runtime_stopped',
          id,
          pid: child.pid,
          startedAt,
          endedAt: new Date().toISOString(),
          code,
          signal,
          expected: stopping || promoting || restarting || code === databaseBusyExitCode,
          diagnosticFile: reports ? diagnosticFile : undefined,
          stderrTail,
        },
        true,
      );
      child = undefined;
      if (stopping) return forced || restarting ? 0 : (code ?? 1);
      if (timedOut) {
        if (
          !settled ||
          !operationId ||
          recoveringStorageOperationId ||
          process.platform === 'win32'
        )
          return storageStartupTimeoutExitCode;
        recoveringStorageOperationId = operationId;
        pendingStorageStartupOperationId = undefined;
        launchStartedAt = Date.now();
        expires = Date.now() + databaseWaitMs;
        continue;
      }
      if (promoting) {
        clearTimeout(deadline);
        if (signal || code !== 0) return code || 1;
        setup = false;
        promoting = false;
        launchStartedAt = Date.now();
        log.info('desktop.setup_worker_exited');
        expires = Date.now() + databaseWaitMs;
        continue;
      }
      // The Windows owner must rebind the account pipe before publishing a new worker.
      if (process.platform === 'win32' && restarting) return effectiveRestartCode;
      if (restarting) {
        recoveringStorageOperationId = undefined;
        launchStartedAt = Date.now();
        if (effectiveRestartCode === configurationRestartExitCode) {
          // The new worker must use the saved repair path even if startup discovered another CLI.
          delete env.HH_DESKTOP_DETECTED_CODEX;
        }
        expires = Date.now() + databaseWaitMs;
        log.info(
          effectiveRestartCode === configurationRestartExitCode
            ? 'runtime.restarting_for_codex_update'
            : effectiveRestartCode === embeddingRestartExitCode
              ? 'runtime.restarting_for_local_embedding'
              : 'runtime.restarting_for_storage',
        );
        continue;
      }
      // This code is emitted only when acquiring SQLite ownership, before recovery/dispatch.
      if (code !== databaseBusyExitCode || Date.now() >= expires) {
        pendingStorageStartupOperationId = undefined;
        return signal ? 1 : (code ?? 1);
      }
      log.info('runtime.waiting_for_database');
      await delay(100);
    }
    return 0;
  } finally {
    if (monitor && monitor.exitCode === null && monitor.signalCode === null) {
      const exited = once(monitor, 'exit');
      const deadline = delay(1500);
      await Promise.race([monitorReady, exited, deadline]);
      if (monitor.connected) monitor.disconnect();
      await Promise.race([exited, deadline]);
      if (monitor.exitCode === null && monitor.signalCode === null) monitor.kill('SIGTERM');
      await exited;
    }
    clearTimeout(deadline);
    process.off('SIGTERM', stop);
    process.off('SIGINT', stop);
    process.stdin.off('end', stop);
    commands?.close();
    process.stdin.destroy();
  }
}
