import type { HhConfigFile } from '../api.js';

/** Private parent/child messages. Credentials never travel on argv or the public Gateway. */
export interface RuntimeLaunchInput {
  file: HhConfigFile;
  directory: string;
  resources: string;
  env: Record<string, string>;
  memoryEnvironment: Record<string, string>;
  storageControlToken?: string;
  storageStartupOperationId?: string;
  codexLogin?: {
    isolatedCodexHome?: boolean | undefined;
    reuseLocalCodexLogin?: boolean | undefined;
    localCodexAccountKey?: string | undefined;
  };
  diagnostics?: { logPath: string; build: import('@hi-harness/contracts').JsonValue };
}
export interface RuntimeReady {
  url: string;
  dataRoot: string;
  canRestart: boolean;
  storageControlAvailable?: true;
}

export interface RuntimeStartupMigrationProgress {
  phase: 'schema' | 'copy' | 'check' | 'verify';
  completed?: number;
  total?: number;
  atMs?: number;
}

export interface RuntimeStartupState {
  nonce: string;
  hostPid: number;
  attemptId: string;
  startedAt: number;
  workerPid?: number;
  storageStartupOperationId?: string;
  recoveringStorageOperationId?: string;
  migration?: RuntimeStartupMigrationProgress;
  migrationPhaseStartedAt?: number;
}

export function isRuntimeStartupMigrationProgress(
  input: unknown,
): input is RuntimeStartupMigrationProgress {
  if (!input || typeof input !== 'object' || !('phase' in input)) return false;
  const { phase, completed, total, atMs } = input as RuntimeStartupMigrationProgress;
  return (
    (phase === 'schema' || phase === 'copy' || phase === 'check' || phase === 'verify') &&
    (completed === undefined || (Number.isSafeInteger(completed) && completed >= 0)) &&
    (total === undefined || (Number.isSafeInteger(total) && total > 0)) &&
    (completed === undefined || total === undefined || completed <= total) &&
    (atMs === undefined || (Number.isSafeInteger(atMs) && atMs >= 0))
  );
}

export function isStorageStartupOperationId(value: unknown): value is string {
  return typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(value);
}

export const runtimeStartupTimeoutMs = 90_000;
export const runtimeMigrationStartupTimeoutMs = 600_000;
export const databaseBusyExitCode = 75;
export const configurationRestartExitCode = 76;
export const embeddingRestartExitCode = 77;
export const storageRestartExitCode = 78;
export const storageStartupTimeoutExitCode = 79;
export const storageDesktopRestartExitCode = 80;

export { installedPlugins } from '../installed-plugins.js';
