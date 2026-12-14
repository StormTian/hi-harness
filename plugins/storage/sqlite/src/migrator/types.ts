import path from 'node:path';
import type { DataScope } from '@hi-harness/contracts';
import { ApplicationError } from '@hi-harness/contracts';
import { readOptionalTextFile, writePrivateTextFile } from '@hi-harness/fs';

export const SQLITE_V2_META_FILENAME = 'v2-meta.json';

export type SqliteV2MigrationPhase = 'schema' | 'copy' | 'check' | 'verify';

export interface SqliteV2MigrationProgress {
  readonly phase: SqliteV2MigrationPhase;
  readonly completed: number;
  readonly total?: number;
  readonly detail?: string;
  readonly atMs?: number;
}

export type SqliteV2MigrationMode = 'initialize' | 'replace';

export type SqliteV2MigrationSourceKind = 'sqlite-v1' | 'sqlite-v2';

export type SqliteV2MigrationMethod = 'split-logical' | 'backup' | 'vacuum-into' | 'v2-logical';

export interface SqliteV2MigrationQuarantineSummary {
  readonly total: number;
  readonly byTable: Readonly<Record<string, number>>;
}

export interface SqliteV2MigrationResult {
  readonly sourceKind: SqliteV2MigrationSourceKind;
  readonly method: SqliteV2MigrationMethod;
  readonly targetDir: string;
  readonly schemaVersion: number;
  readonly agents: readonly DataScope[];
  readonly counts: Readonly<Record<string, number>>;
  readonly quarantined?: SqliteV2MigrationQuarantineSummary;
}

export interface SqliteV2Metadata {
  readonly schemaVersion: number;
  readonly createdAt: string;
  readonly migratedFrom?: SqliteV2MigrationSourceKind;
  readonly migrationRunId?: string;
  readonly sourceFileKey?: string;
}

export interface SqliteV1ToV2MigrationOptions {
  readonly sourceFilePath: string;
  readonly targetDir: string;
  readonly mode?: SqliteV2MigrationMode;
  readonly migrationRunId?: string;
  readonly sourceFileKey?: string;
  readonly legacyScope?: DataScope;
  readonly legacyWorkspaceId?: string;
  readonly quarantineAnomalies?: boolean;
  readonly strictAnomalies?: boolean;
  readonly minFreeSpaceHeadroomBytes?: number;
  readonly batchSize?: number;
  readonly busyTimeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly onProgress?: (progress: SqliteV2MigrationProgress) => void;
  readonly now?: () => string;
}

export interface SqliteV2ToV2MigrationOptions {
  readonly sourceDir: string;
  readonly targetDir: string;
  readonly mode?: SqliteV2MigrationMode;
  readonly targetSchemaVersion?: number;
  readonly forceLogical?: boolean;
  readonly method?: 'auto' | 'backup' | 'vacuum-into' | 'v2-logical';
  readonly minFreeSpaceHeadroomBytes?: number;
  readonly batchSize?: number;
  readonly busyTimeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly onProgress?: (progress: SqliteV2MigrationProgress) => void;
  readonly now?: () => string;
}

/** Reads and validates `<rootDir>/v2-meta.json`, returning `null` if absent. */
export async function readSqliteV2Metadata(rootDir: string): Promise<SqliteV2Metadata | null> {
  const metaPath = path.join(path.resolve(rootDir), SQLITE_V2_META_FILENAME);
  const raw = await readOptionalTextFile(metaPath);
  if (raw === null) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new ApplicationError(
      'invalid_request',
      'storage_migration_invalid_source: unreadable v2-meta.json',
    );
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new ApplicationError(
      'invalid_request',
      'storage_migration_invalid_source: malformed v2-meta.json',
    );
  }

  const obj = parsed as Record<string, unknown>;
  const schemaVersion = obj['schemaVersion'];
  const createdAt = obj['createdAt'];
  const migratedFrom = obj['migratedFrom'];
  const migrationRunId = obj['migrationRunId'];
  const sourceFileKey = obj['sourceFileKey'];
  if (
    typeof schemaVersion !== 'number' ||
    !Number.isInteger(schemaVersion) ||
    schemaVersion < 1 ||
    typeof createdAt !== 'string' ||
    createdAt.length === 0 ||
    (migratedFrom !== undefined && migratedFrom !== 'sqlite-v1' && migratedFrom !== 'sqlite-v2') ||
    (migrationRunId !== undefined &&
      (typeof migrationRunId !== 'string' || migrationRunId.length === 0)) ||
    (sourceFileKey !== undefined &&
      (typeof sourceFileKey !== 'string' || sourceFileKey.length === 0))
  ) {
    throw new ApplicationError(
      'invalid_request',
      'storage_migration_invalid_source: invalid v2-meta.json fields',
    );
  }

  return {
    schemaVersion,
    createdAt,
    ...(migratedFrom !== undefined ? { migratedFrom } : {}),
    ...(migrationRunId !== undefined ? { migrationRunId } : {}),
    ...(sourceFileKey !== undefined ? { sourceFileKey } : {}),
  };
}

/** Writes `<rootDir>/v2-meta.json` atomically with private permissions. */
export async function writeSqliteV2Metadata(
  rootDir: string,
  metadata: SqliteV2Metadata,
): Promise<void> {
  const metaPath = path.join(path.resolve(rootDir), SQLITE_V2_META_FILENAME);
  const payload = `${JSON.stringify(metadata, null, 2)}\n`;
  await writePrivateTextFile(metaPath, payload);
}
