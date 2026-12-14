import { createHash } from 'node:crypto';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ApplicationError, assertDataScope, type DataScope } from '@hi-harness/contracts';
import {
  isLocalRegularFile,
  listDirectories,
  prepareLocalDatabaseFile,
  readOptionalTextFile,
  recoverInterruptedDirectorySwap,
  resolveCanonicalPath,
  writePrivateTextFile,
} from '@hi-harness/fs';
import {
  configureSqliteConnection,
  PA_EVENTS_SCHEMA_SQL,
  PA_MAIN_RUNTIME_INDEX_STATEMENTS,
  PA_MAIN_SCHEMA_SQL,
  ORIGINAL_CONVERSATION_INDEX_SQL,
  PA_MEMORY_SCHEMA_SQL,
  SHARED_SCHEMA_SQL,
  SQLITE_V2_SCHEMA_VERSION,
} from '@hi-harness/sqlite-store-shared';
import {
  parseStreamKey,
  toPhysicalAgentDomain,
  type AgentStreamDomain,
  type PhysicalAgentDomain,
  type StreamKey,
} from '@hi-harness/storage';

const AGENT_DOMAINS: readonly PhysicalAgentDomain[] = ['main', 'events', 'memory'];

const DOMAIN_FILENAMES: Readonly<Record<PhysicalAgentDomain, string>> = {
  main: 'pa-main.sqlite',
  events: 'pa-events.sqlite',
  memory: 'pa-memory.sqlite',
};

const DOMAIN_SCHEMAS: Readonly<Record<PhysicalAgentDomain, string>> = {
  main: PA_MAIN_SCHEMA_SQL,
  events: PA_EVENTS_SCHEMA_SQL,
  memory: PA_MEMORY_SCHEMA_SQL,
};

const SHARED_FILE_KEY = 'shared';
const DEFAULT_BUSY_TIMEOUT_MS = 5000;
const DISCOVER_AGENTS_CONCURRENCY = 16;

export interface SqliteV2LayoutOptions {
  readonly rootDir: string;
  readonly exclusive?: boolean;
  /** When true, `initialize()` fails closed with `storage_v2_missing_primary` if `shared.sqlite` does not already exist. */
  readonly existingOnly?: boolean;
  readonly synchronous?: 'FULL' | 'NORMAL';
  readonly busyTimeoutMs?: number;
}

export interface SqliteV2LayoutStats {
  readonly roOpenCount: number;
  readonly rwOpenCount: number;
  readonly activeRoHandles: number;
  readonly activeRwHandles: number;
  readonly discoveredAgentCount: number;
  readonly closed: boolean;
}

type SlotDomain = 'shared' | PhysicalAgentDomain;

const SCHEMA_SENTINEL_TABLES: Readonly<Record<SlotDomain, string>> = {
  shared: 'accounts',
  main: 'records',
  events: 'records',
  memory: 'memory_documents',
};

interface FileSlot {
  readonly fileKey: string;
  readonly domain: SlotDomain;
  readonly filePath: string;
  readonly schemaSql: string;
  existsOnDisk: boolean;
  rw: DatabaseSync | null;
  ro: DatabaseSync | null;
  rwOpenCount: number;
  roOpenCount: number;
}

/**
 * Computes a deterministic, filesystem-safe 32-char lowercase hex directory name
 * for a `(tenantId, accountId, agentId)` PA scope (zero path-traversal or OS filename issues).
 */
export function computeAgentDirName(scope: DataScope): string {
  assertDataScope(scope);
  return createHash('sha256')
    .update(JSON.stringify([scope.tenantId, scope.accountId, scope.agentId]))
    .digest('hex')
    .slice(0, 32);
}

function cloneScope(scope: DataScope): DataScope {
  return {
    tenantId: scope.tenantId,
    accountId: scope.accountId,
    agentId: scope.agentId,
  };
}

function parseScopeJson(raw: string, expectedDirName: string): DataScope | null {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const obj = parsed as Record<string, unknown>;
    if (
      typeof obj['tenantId'] !== 'string' ||
      typeof obj['accountId'] !== 'string' ||
      typeof obj['agentId'] !== 'string'
    ) {
      return null;
    }
    const scope: DataScope = {
      tenantId: obj['tenantId'],
      accountId: obj['accountId'],
      agentId: obj['agentId'],
    };
    assertDataScope(scope);
    if (computeAgentDirName(scope) !== expectedDirName) {
      return null;
    }
    return scope;
  } catch {
    return null;
  }
}

function isSqliteCantOpenError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const candidate = error as { code?: unknown; errcode?: unknown };
  return (
    candidate.code === 'ERR_SQLITE_ERROR' &&
    (candidate.errcode === 14 || candidate.errcode === 1038)
  );
}

function closeQuietly(db: DatabaseSync): void {
  try {
    db.close();
  } catch {
    // Best-effort cleanup on rollback/failure path.
  }
}

function isSchemaInitialized(db: DatabaseSync, domain: SlotDomain): boolean {
  const versionRow = db.prepare('PRAGMA user_version').get();
  if (Number(versionRow?.['user_version'] ?? 0) >= SQLITE_V2_SCHEMA_VERSION) {
    return true;
  }
  // Backward compatibility for existing v2 DBs created before PRAGMA user_version was stamped.
  const sentinel = SCHEMA_SENTINEL_TABLES[domain];
  const tableRow = db
    .prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1")
    .get(sentinel);
  return tableRow !== undefined;
}

function initializeSchemaAtomically(rw: DatabaseSync, schemaSql: string): void {
  const versionRow = rw.prepare('PRAGMA user_version').get();
  if (Number(versionRow?.['user_version'] ?? 0) >= SQLITE_V2_SCHEMA_VERSION) {
    return;
  }
  rw.exec('BEGIN IMMEDIATE;');
  try {
    const recheck = rw.prepare('PRAGMA user_version').get();
    if (Number(recheck?.['user_version'] ?? 0) < SQLITE_V2_SCHEMA_VERSION) {
      rw.exec(schemaSql);
      rw.exec(`PRAGMA user_version = ${SQLITE_V2_SCHEMA_VERSION};`);
    }
    rw.exec('COMMIT;');
  } catch (error) {
    try {
      rw.exec('ROLLBACK;');
    } catch {
      // Best-effort rollback if SQLite already aborted the transaction.
    }
    throw error;
  }
}

/**
 * Manages the physical SQLite v2 `1 + 3N` directory layout and persistent per-file RO/RW handle pool:
 * - `<instanceRoot>/shared.sqlite`
 * - `<instanceRoot>/agents/<agentDir>/scope.json`
 * - `<instanceRoot>/agents/<agentDir>/pa-main.sqlite`
 * - `<instanceRoot>/agents/<agentDir>/pa-events.sqlite`
 * - `<instanceRoot>/agents/<agentDir>/pa-memory.sqlite`
 */
export class SqliteV2Layout {
  private instanceRoot: string;
  readonly exclusive: boolean;
  readonly existingOnly: boolean;
  readonly synchronous: 'FULL' | 'NORMAL';
  readonly busyTimeoutMs: number;

  private readonly slots = new Map<string, FileSlot>();
  private readonly discoveredScopes = new Map<string, DataScope>();
  private readonly persistedScopes = new Set<string>();
  private readonly inFlightInit = new Map<string, Promise<DatabaseSync>>();
  private readonly inFlightScopePersist = new Map<string, Promise<void>>();
  private initialized = false;
  private closed = false;

  constructor(options: SqliteV2LayoutOptions) {
    if (!options.rootDir || typeof options.rootDir !== 'string') {
      throw new Error('SqliteV2Layout requires a non-empty rootDir');
    }
    this.instanceRoot = path.resolve(options.rootDir);
    this.exclusive = options.exclusive ?? true;
    this.existingOnly = options.existingOnly ?? false;
    this.synchronous = options.synchronous ?? 'FULL';
    this.busyTimeoutMs = options.busyTimeoutMs ?? DEFAULT_BUSY_TIMEOUT_MS;
  }

  get rootDir(): string {
    return this.instanceRoot;
  }

  get sharedDbPath(): string {
    return path.join(this.instanceRoot, 'shared.sqlite');
  }

  get agentsDir(): string {
    return path.join(this.instanceRoot, 'agents');
  }

  get isClosed(): boolean {
    return this.closed;
  }

  agentDirectory(scope: DataScope): string {
    return path.join(this.agentsDir, computeAgentDirName(scope));
  }

  agentScopeFilePath(scope: DataScope): string {
    return path.join(this.agentDirectory(scope), 'scope.json');
  }

  agentDbPath(scope: DataScope, domain: AgentStreamDomain): string {
    return path.join(this.agentDirectory(scope), DOMAIN_FILENAMES[toPhysicalAgentDomain(domain)]);
  }

  private assertOpen(): void {
    if (this.closed) {
      throw new ApplicationError('unavailable', 'storage_closed');
    }
  }

  private getOrCreateSlot(
    fileKey: string,
    domain: SlotDomain,
    filePath: string,
    schemaSql: string,
  ): FileSlot {
    let slot = this.slots.get(fileKey);
    if (!slot) {
      slot = {
        fileKey,
        domain,
        filePath,
        schemaSql,
        existsOnDisk: false,
        rw: null,
        ro: null,
        rwOpenCount: 0,
        roOpenCount: 0,
      };
      this.slots.set(fileKey, slot);
    }
    return slot;
  }

  private openReadOnlyHandle(slot: FileSlot): DatabaseSync | null {
    const ro = new DatabaseSync(slot.filePath, { readOnly: true });
    try {
      configureSqliteConnection(ro, {
        readOnly: true,
        busyTimeoutMs: this.busyTimeoutMs,
      });
      if (!isSchemaInitialized(ro, slot.domain)) {
        closeQuietly(ro);
        if (this.exclusive) {
          slot.existsOnDisk = false;
          return null;
        }
        throw new ApplicationError('unavailable', 'storage_initializing');
      }
    } catch (error) {
      closeQuietly(ro);
      throw error;
    }
    slot.ro = ro;
    slot.roOpenCount += 1;
    return ro;
  }

  /**
   * Recovers any interrupted directory swap, initializes `<instanceRoot>/shared.sqlite`
   * (applying `SHARED_SCHEMA_SQL`), and discovers all previously persisted PA scopes under
   * `<instanceRoot>/agents/`.
   */
  async initialize(): Promise<void> {
    this.assertOpen();
    if (this.initialized) return;

    const canonicalRoot = await resolveCanonicalPath(this.instanceRoot);
    await recoverInterruptedDirectorySwap(canonicalRoot);
    this.assertOpen();
    this.instanceRoot = canonicalRoot;

    if (this.existingOnly && !(await isLocalRegularFile(this.sharedDbPath))) {
      throw new ApplicationError('not_found', 'storage_v2_missing_primary');
    }

    const resolvedSharedPath = await prepareLocalDatabaseFile(this.sharedDbPath);
    this.assertOpen();
    this.instanceRoot = path.dirname(resolvedSharedPath);

    try {
      await this.ensureSharedRw();
      await this.discoverAgents();
    } catch (error) {
      await this.close().catch(() => undefined);
      throw error;
    }
    this.initialized = true;
  }

  private async ensureSharedRw(): Promise<DatabaseSync> {
    this.assertOpen();
    const slot = this.getOrCreateSlot(
      SHARED_FILE_KEY,
      'shared',
      this.sharedDbPath,
      SHARED_SCHEMA_SQL,
    );
    if (slot.rw) return slot.rw;

    const pending = this.inFlightInit.get(SHARED_FILE_KEY);
    if (pending) return pending;

    const initPromise = (async (): Promise<DatabaseSync> => {
      if (this.existingOnly && !(await isLocalRegularFile(slot.filePath))) {
        throw new ApplicationError('not_found', 'storage_v2_missing_primary');
      }
      const resolvedPath = await prepareLocalDatabaseFile(slot.filePath);
      if (this.closed) {
        throw new ApplicationError('unavailable', 'storage_closed');
      }
      const rw = new DatabaseSync(resolvedPath);
      try {
        configureSqliteConnection(rw, {
          readOnly: false,
          synchronous: this.synchronous,
          busyTimeoutMs: this.busyTimeoutMs,
        });
        initializeSchemaAtomically(rw, slot.schemaSql);
      } catch (error) {
        closeQuietly(rw);
        throw error;
      }
      if (this.closed) {
        closeQuietly(rw);
        throw new ApplicationError('unavailable', 'storage_closed');
      }
      this.slots.set(SHARED_FILE_KEY, slot);
      slot.rw = rw;
      slot.existsOnDisk = true;
      slot.rwOpenCount += 1;
      return rw;
    })();

    this.inFlightInit.set(SHARED_FILE_KEY, initPromise);
    try {
      return await initPromise;
    } finally {
      this.inFlightInit.delete(SHARED_FILE_KEY);
    }
  }

  private async persistScopeFile(agentDir: string, scope: DataScope): Promise<void> {
    if (this.persistedScopes.has(agentDir)) return;
    const pending = this.inFlightScopePersist.get(agentDir);
    if (pending) {
      await pending;
      return;
    }
    const scopePath = path.join(this.agentsDir, agentDir, 'scope.json');
    const payload = `${JSON.stringify(
      {
        tenantId: scope.tenantId,
        accountId: scope.accountId,
        agentId: scope.agentId,
      },
      null,
      2,
    )}\n`;
    const promise = (async () => {
      await writePrivateTextFile(scopePath, payload);
      this.persistedScopes.add(agentDir);
      if (!this.discoveredScopes.has(agentDir)) {
        this.discoveredScopes.set(agentDir, cloneScope(scope));
      }
    })();
    this.inFlightScopePersist.set(agentDir, promise);
    try {
      await promise;
    } finally {
      this.inFlightScopePersist.delete(agentDir);
    }
  }

  /**
   * Lazily materializes a single PA domain file (`pa-main.sqlite`, `pa-events.sqlite`, or
   * `pa-memory.sqlite`) along with its `scope.json` descriptor, returning its RW connection.
   */
  async ensureAgentFile(scope: DataScope, domain: AgentStreamDomain): Promise<DatabaseSync> {
    this.assertOpen();
    assertDataScope(scope);

    const physicalDomain = toPhysicalAgentDomain(domain);
    const agentDir = computeAgentDirName(scope);
    const fileKey = `${agentDir}:${physicalDomain}`;
    const filePath = path.join(this.agentsDir, agentDir, DOMAIN_FILENAMES[physicalDomain]);
    const slot = this.getOrCreateSlot(
      fileKey,
      physicalDomain,
      filePath,
      DOMAIN_SCHEMAS[physicalDomain],
    );
    if (slot.rw) return slot.rw;

    const pending = this.inFlightInit.get(fileKey);
    if (pending) return pending;

    const initPromise = (async (): Promise<DatabaseSync> => {
      // Persist scope.json first so a crash after DB creation never leaves an undiscoverable PA.
      await this.persistScopeFile(agentDir, scope);
      if (this.closed) {
        throw new ApplicationError('unavailable', 'storage_closed');
      }

      const resolvedPath = await prepareLocalDatabaseFile(filePath);
      if (this.closed) {
        throw new ApplicationError('unavailable', 'storage_closed');
      }

      const rw = new DatabaseSync(resolvedPath);
      try {
        configureSqliteConnection(rw, {
          readOnly: false,
          synchronous: this.synchronous,
          busyTimeoutMs: this.busyTimeoutMs,
        });
        initializeSchemaAtomically(rw, slot.schemaSql);
        // Existing split databases already have the current table layout.
        if (physicalDomain === 'memory') rw.exec(ORIGINAL_CONVERSATION_INDEX_SQL);
        if (physicalDomain === 'main') {
          for (const sql of PA_MAIN_RUNTIME_INDEX_STATEMENTS) rw.exec(sql);
        }
      } catch (error) {
        closeQuietly(rw);
        throw error;
      }

      if (this.closed) {
        closeQuietly(rw);
        throw new ApplicationError('unavailable', 'storage_closed');
      }

      this.slots.set(fileKey, slot);
      slot.rw = rw;
      slot.existsOnDisk = true;
      slot.rwOpenCount += 1;
      if (!this.discoveredScopes.has(agentDir)) {
        this.discoveredScopes.set(agentDir, cloneScope(scope));
      }
      return rw;
    })();

    this.inFlightInit.set(fileKey, initPromise);
    try {
      return await initPromise;
    } finally {
      this.inFlightInit.delete(fileKey);
    }
  }

  /** Explicitly materializes all 3 SQLite files and `scope.json` for a PA scope. */
  async ensureAgentFiles(scope: DataScope): Promise<void> {
    this.assertOpen();
    assertDataScope(scope);
    for (const domain of AGENT_DOMAINS) {
      await this.ensureAgentFile(scope, domain);
    }
  }

  /** Returns the RW `DatabaseSync` handle for `streamKey`, materializing the target file if needed. */
  async getWritableDb(streamKey: StreamKey): Promise<DatabaseSync> {
    this.assertOpen();
    const parsed = parseStreamKey(streamKey);
    if (parsed.domain === 'shared') {
      return this.ensureSharedRw();
    }
    return this.ensureAgentFile(parsed.scope, parsed.domain);
  }

  /** Returns the persistent RO `DatabaseSync` handle for `<instanceRoot>/shared.sqlite`. */
  getSharedReadOnlyDb(): DatabaseSync {
    this.assertOpen();
    const slot = this.slots.get(SHARED_FILE_KEY);
    if (!slot || !slot.existsOnDisk) {
      throw new ApplicationError('unavailable', 'SqliteV2Layout is not initialized');
    }
    if (slot.ro) return slot.ro;
    const ro = this.openReadOnlyHandle(slot);
    if (!ro) {
      throw new ApplicationError('unavailable', 'storage_initializing');
    }
    return ro;
  }

  /**
   * Returns the persistent RO `DatabaseSync` handle for a PA domain file, or `null` if that
   * PA file has never been materialized on disk (never creates empty files on read).
   */
  getReadOnlyDb(scope: DataScope, domain: AgentStreamDomain): DatabaseSync | null {
    this.assertOpen();
    assertDataScope(scope);

    const physicalDomain = toPhysicalAgentDomain(domain);
    const agentDir = computeAgentDirName(scope);
    const fileKey = `${agentDir}:${physicalDomain}`;
    const existing = this.slots.get(fileKey);
    if (existing?.ro) {
      return existing.ro;
    }
    if (existing?.existsOnDisk) {
      return this.openReadOnlyHandle(existing);
    }
    if (this.exclusive) {
      return null;
    }

    // Non-exclusive mode: an external process may have materialized this PA file after startup.
    // Probe disk before mutating `this.slots` so an RO CANTOPEN can never delete an in-flight RW slot.
    const filePath = path.join(this.agentsDir, agentDir, DOMAIN_FILENAMES[physicalDomain]);
    let ro: DatabaseSync;
    try {
      ro = new DatabaseSync(filePath, { readOnly: true });
      try {
        configureSqliteConnection(ro, {
          readOnly: true,
          busyTimeoutMs: this.busyTimeoutMs,
        });
        if (!isSchemaInitialized(ro, physicalDomain)) {
          closeQuietly(ro);
          throw new ApplicationError('unavailable', 'storage_initializing');
        }
      } catch (error) {
        closeQuietly(ro);
        throw error;
      }
    } catch (error) {
      if (isSqliteCantOpenError(error)) {
        return null;
      }
      throw error;
    }

    const slot = this.getOrCreateSlot(
      fileKey,
      physicalDomain,
      filePath,
      DOMAIN_SCHEMAS[physicalDomain],
    );
    if (slot.ro) {
      closeQuietly(ro);
      return slot.ro;
    }
    slot.ro = ro;
    slot.roOpenCount += 1;
    slot.existsOnDisk = true;
    if (!this.discoveredScopes.has(agentDir)) {
      this.discoveredScopes.set(agentDir, cloneScope(scope));
    }
    return ro;
  }

  /** Returns the persistent RO `DatabaseSync` handle for `streamKey`, or `null` if unmaterialized. */
  getReadOnlyDbForStream(streamKey: StreamKey): DatabaseSync | null {
    this.assertOpen();
    const parsed = parseStreamKey(streamKey);
    if (parsed.domain === 'shared') {
      return this.getSharedReadOnlyDb();
    }
    return this.getReadOnlyDb(parsed.scope, parsed.domain);
  }

  /**
   * Scans `<instanceRoot>/agents/` via `@hi-harness/fs` to discover persisted PA scopes and existing
   * domain `.sqlite` files across restarts.
   */
  async discoverAgents(): Promise<readonly DataScope[]> {
    this.assertOpen();
    const directories = await listDirectories(this.agentsDir);
    if (directories.length === 0) {
      return this.listDiscoveredScopes();
    }

    const inspectDirectory = async (dirName: string): Promise<void> => {
      if (this.closed) return;
      const scopeRaw = await readOptionalTextFile(path.join(this.agentsDir, dirName, 'scope.json'));
      if (scopeRaw === null || this.closed) return;
      const scope = parseScopeJson(scopeRaw, dirName);
      if (!scope) return;

      const domainChecks = await Promise.all(
        AGENT_DOMAINS.map(async (domain) => {
          const filePath = path.join(this.agentsDir, dirName, DOMAIN_FILENAMES[domain]);
          const exists = await isLocalRegularFile(filePath);
          return { domain, filePath, exists };
        }),
      );
      if (this.closed) return;

      this.discoveredScopes.set(dirName, scope);
      this.persistedScopes.add(dirName);

      for (const { domain, filePath, exists } of domainChecks) {
        if (exists) {
          const fileKey = `${dirName}:${domain}`;
          const slot = this.getOrCreateSlot(fileKey, domain, filePath, DOMAIN_SCHEMAS[domain]);
          slot.existsOnDisk = true;
        }
      }
    };

    const workerCount = Math.min(DISCOVER_AGENTS_CONCURRENCY, directories.length);
    let nextIndex = 0;
    await Promise.all(
      Array.from({ length: workerCount }, async () => {
        while (!this.closed) {
          const currentIndex = nextIndex++;
          if (currentIndex >= directories.length) break;
          await inspectDirectory(directories[currentIndex]!);
        }
      }),
    );

    return this.listDiscoveredScopes();
  }

  private sortedDiscoveredScopes(): readonly DataScope[] {
    return [...this.discoveredScopes.entries()]
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
      .map(([, scope]) => scope);
  }

  /** Returns all currently known PA scopes in deterministic order. */
  listDiscoveredScopes(): readonly DataScope[] {
    return this.sortedDiscoveredScopes().map(cloneScope);
  }

  /** Refreshes PA discovery from disk when running in non-exclusive (`exclusive === false`) mode. */
  async refreshAgentsIfShared(): Promise<void> {
    this.assertOpen();
    if (!this.exclusive) {
      await this.discoverAgents();
    }
  }

  /**
   * Lists all known PA scopes, refreshing from disk first in non-exclusive mode so
   * externally created PAs are immediately visible.
   */
  async listAllAgents(): Promise<readonly DataScope[]> {
    await this.refreshAgentsIfShared();
    return this.listDiscoveredScopes();
  }

  /**
   * Returns persistent RO handles for all discovered PAs owned by `(tenantId, accountId)`
   * across the specified `domains`, skipping unmaterialized files without creating them.
   */
  listAccountReadOnlyDbs(
    tenantId: string,
    accountId: string,
    domains: readonly AgentStreamDomain[],
  ): readonly DatabaseSync[] {
    this.assertOpen();
    const result: DatabaseSync[] = [];
    const physicalDomains = [...new Set(domains.map(toPhysicalAgentDomain))];
    for (const scope of this.sortedDiscoveredScopes()) {
      if (scope.tenantId !== tenantId || scope.accountId !== accountId) continue;
      for (const domain of physicalDomains) {
        const db = this.getReadOnlyDb(scope, domain);
        if (db) result.push(db);
      }
    }
    return result;
  }

  /**
   * Returns persistent RO handles for a single domain across every discovered PA,
   * skipping unmaterialized files without creating them.
   */
  listAllReadOnlyDbs(domain: AgentStreamDomain): readonly DatabaseSync[] {
    this.assertOpen();
    const result: DatabaseSync[] = [];
    for (const scope of this.sortedDiscoveredScopes()) {
      const db = this.getReadOnlyDb(scope, domain);
      if (db) result.push(db);
    }
    return result;
  }

  /**
   * Visits every materialized PA database for `domain` without inflating the persistent `slot.ro`
   * pool: reuses an already-cached `slot.ro` when open, otherwise opens a temporary RO handle
   * (verified via `isSchemaInitialized`) and closes it immediately in `finally`.
   */
  forEachReadOnlyDb(domain: AgentStreamDomain, visitor: (db: DatabaseSync) => void): void {
    this.assertOpen();
    const physicalDomain = toPhysicalAgentDomain(domain);
    for (const scope of this.sortedDiscoveredScopes()) {
      const agentDir = computeAgentDirName(scope);
      const fileKey = `${agentDir}:${physicalDomain}`;
      const slot = this.slots.get(fileKey);
      if (!slot || !slot.existsOnDisk) continue;
      if (slot.ro) {
        visitor(slot.ro);
        continue;
      }
      let tempRo: DatabaseSync;
      try {
        tempRo = new DatabaseSync(slot.filePath, { readOnly: true });
      } catch (error) {
        if (isSqliteCantOpenError(error)) {
          if (this.exclusive) {
            slot.existsOnDisk = false;
          }
          continue;
        }
        throw error;
      }
      try {
        configureSqliteConnection(tempRo, {
          readOnly: true,
          busyTimeoutMs: this.busyTimeoutMs,
        });
        if (!isSchemaInitialized(tempRo, slot.domain)) {
          if (this.exclusive) {
            slot.existsOnDisk = false;
            continue;
          }
          throw new ApplicationError('unavailable', 'storage_initializing');
        }
        visitor(tempRo);
      } finally {
        closeQuietly(tempRo);
      }
    }
  }

  /** Returns pool diagnostics (handle open counts and active handles). */
  stats(): SqliteV2LayoutStats {
    let roOpenCount = 0;
    let rwOpenCount = 0;
    let activeRoHandles = 0;
    let activeRwHandles = 0;
    for (const slot of this.slots.values()) {
      roOpenCount += slot.roOpenCount;
      rwOpenCount += slot.rwOpenCount;
      if (slot.ro) activeRoHandles += 1;
      if (slot.rw) activeRwHandles += 1;
    }
    return {
      roOpenCount,
      rwOpenCount,
      activeRoHandles,
      activeRwHandles,
      discoveredAgentCount: this.discoveredScopes.size,
      closed: this.closed,
    };
  }

  /** Idempotently closes every open RO and RW SQLite handle managed by this layout. */
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;

    if (this.inFlightInit.size > 0) {
      await Promise.allSettled([...this.inFlightInit.values()]);
    }
    if (this.inFlightScopePersist.size > 0) {
      await Promise.allSettled([...this.inFlightScopePersist.values()]);
    }

    let firstError: unknown = null;
    for (const slot of this.slots.values()) {
      if (slot.ro) {
        const handle = slot.ro;
        slot.ro = null;
        try {
          handle.close();
        } catch (error) {
          firstError ??= error;
        }
      }
      if (slot.rw) {
        const handle = slot.rw;
        slot.rw = null;
        try {
          handle.close();
        } catch (error) {
          firstError ??= error;
        }
      }
    }

    if (firstError !== null) {
      throw firstError;
    }
  }
}
