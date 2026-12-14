import type { JsonValue } from '@hi-harness/contracts';
import type { StoredRecord } from '../api.js';
import type { StorageBackendReader } from './backend.js';
import type { LogicalMutationBatch } from './mutations.js';
import { resolveRecordStreamKey, type RecordScope, type StreamKey } from './stream-key.js';

type ItemSelector = (value: never, key: string) => unknown;

interface CachedRecordEntry {
  readonly streamKey: StreamKey;
  readonly revision: number;
  readonly json: string;
  readonly items: Map<ItemSelector, Map<string, string>>;
  bytes: number;
  count: number;
}

export interface RecordCacheOptions {
  readonly maxBytes?: number;
  readonly maxEntries?: number;
}

export interface RecordCacheStats {
  readonly entries: number;
  readonly itemEntries: number;
  readonly totalCount: number;
  readonly bytes: number;
  readonly maxEntries: number;
  readonly maxBytes: number;
  readonly hits: number;
  readonly misses: number;
  readonly evictions: number;
}

const DEFAULT_MAX_BYTES = 64 * 1024 * 1024; // 64 MiB
const DEFAULT_MAX_ENTRIES = 2048;

function makeRecordCacheKey(scope: RecordScope, collection: string, id: string): string {
  return JSON.stringify([scope.tenantId, scope.accountId, scope.agentId, collection, id]);
}

/**
 * Bounded process-level LRU record cache storing immutable JSON strings only.
 * Every read returns a fresh `JSON.parse` copy so caller mutations can never corrupt cached state.
 */
export class RecordCache {
  private readonly entries = new Map<string, CachedRecordEntry>();
  private readonly byStreamKey = new Map<StreamKey, Set<string>>();
  private readonly maxBytes: number;
  private readonly maxEntries: number;
  private bytes = 0;
  private totalCount = 0;
  private hits = 0;
  private misses = 0;
  private evictions = 0;

  constructor(options: RecordCacheOptions = {}) {
    this.maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
    this.maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES;
    if (!Number.isInteger(this.maxBytes) || this.maxBytes <= 0) {
      throw new RangeError(`RecordCache maxBytes must be a positive integer, got ${this.maxBytes}`);
    }
    if (!Number.isInteger(this.maxEntries) || this.maxEntries <= 0) {
      throw new RangeError(
        `RecordCache maxEntries must be a positive integer, got ${this.maxEntries}`,
      );
    }
  }

  private removeKey(key: string, isEviction = false): boolean {
    const entry = this.entries.get(key);
    if (!entry) return false;
    this.bytes -= entry.bytes;
    this.totalCount -= entry.count;
    this.entries.delete(key);
    const bucket = this.byStreamKey.get(entry.streamKey);
    if (bucket) {
      bucket.delete(key);
      if (bucket.size === 0) this.byStreamKey.delete(entry.streamKey);
    }
    if (isEviction) this.evictions++;
    return true;
  }

  private trim(): void {
    while (this.bytes > this.maxBytes || this.totalCount > this.maxEntries) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey === undefined) break;
      this.removeKey(oldestKey, true);
    }
  }

  private touch(key: string): CachedRecordEntry | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry;
  }

  getRaw(
    scope: RecordScope,
    collection: string,
    id: string,
  ): { readonly revision: number; readonly json: string } | null {
    const key = makeRecordCacheKey(scope, collection, id);
    const entry = this.touch(key);
    if (!entry) {
      this.misses++;
      return null;
    }
    this.hits++;
    return { revision: entry.revision, json: entry.json };
  }

  get<T = JsonValue>(scope: RecordScope, collection: string, id: string): StoredRecord<T> | null {
    const raw = this.getRaw(scope, collection, id);
    if (!raw) return null;
    return {
      id,
      revision: raw.revision,
      value: JSON.parse(raw.json) as T,
    };
  }

  /**
   * Returns a fresh copy of a pure projection (`selector(value, itemKey)`), caching the
   * serialized projection alongside the parent record to avoid re-parsing large JSON blobs.
   */
  getItem<T, R>(
    scope: RecordScope,
    collection: string,
    id: string,
    selector: (value: T, key: string) => R,
    itemKey: string,
  ): StoredRecord<R> | null {
    const key = makeRecordCacheKey(scope, collection, id);
    const entry = this.touch(key);
    if (!entry) {
      this.misses++;
      return null;
    }
    this.hits++;
    const typedSelector = selector as unknown as ItemSelector;
    const cachedProjection = entry.items.get(typedSelector)?.get(itemKey);
    if (cachedProjection !== undefined) {
      return {
        id,
        revision: entry.revision,
        value: JSON.parse(cachedProjection) as R,
      };
    }
    const projected = selector(JSON.parse(entry.json) as T, itemKey);
    if (projected === undefined) {
      return { id, revision: entry.revision, value: projected };
    }
    const projectedJson = JSON.stringify(projected);
    const addedBytes = 2 * (itemKey.length + projectedJson.length);
    if (entry.bytes + addedBytes <= this.maxBytes && entry.count + 1 <= this.maxEntries) {
      let bucket = entry.items.get(typedSelector);
      if (!bucket) {
        bucket = new Map();
        entry.items.set(typedSelector, bucket);
      }
      bucket.set(itemKey, projectedJson);
      entry.bytes += addedBytes;
      entry.count++;
      this.bytes += addedBytes;
      this.totalCount++;
      this.trim();
    }
    return {
      id,
      revision: entry.revision,
      value: JSON.parse(projectedJson) as R,
    };
  }

  set(
    scope: RecordScope,
    collection: string,
    id: string,
    revision: number,
    value: JsonValue,
  ): void {
    this.setRaw(scope, collection, id, revision, JSON.stringify(value));
  }

  setRaw(scope: RecordScope, collection: string, id: string, revision: number, json: string): void {
    const key = makeRecordCacheKey(scope, collection, id);
    const streamKey = resolveRecordStreamKey(scope, collection);
    const entryBytes = 2 * (key.length + json.length);
    this.removeKey(key, false);
    if (entryBytes > this.maxBytes) return;
    const entry: CachedRecordEntry = {
      streamKey,
      revision,
      json,
      items: new Map(),
      bytes: entryBytes,
      count: 1,
    };
    this.entries.set(key, entry);
    let bucket = this.byStreamKey.get(streamKey);
    if (!bucket) {
      bucket = new Set();
      this.byStreamKey.set(streamKey, bucket);
    }
    bucket.add(key);
    this.bytes += entryBytes;
    this.totalCount += 1;
    this.trim();
  }

  delete(scope: RecordScope, collection: string, id: string): boolean {
    return this.removeKey(makeRecordCacheKey(scope, collection, id), false);
  }

  clear(): void {
    this.entries.clear();
    this.byStreamKey.clear();
    this.bytes = 0;
    this.totalCount = 0;
  }

  /** Removes every cached record mapped to `streamKey` and returns how many were removed. */
  clearDomain(streamKey: StreamKey): number {
    const bucket = this.byStreamKey.get(streamKey);
    if (!bucket) return 0;
    const keys = [...bucket];
    for (const key of keys) {
      this.removeKey(key, false);
    }
    return keys.length;
  }

  /** Synchronizes the cache after a Primary commit succeeds. */
  applyBatch(batch: LogicalMutationBatch): void {
    for (const mutation of batch.mutations) {
      if (mutation.op === 'record.put') {
        this.set(
          mutation.scope,
          mutation.collection,
          mutation.id,
          mutation.revision,
          mutation.value,
        );
      } else if (mutation.op === 'record.delete') {
        this.delete(mutation.scope, mutation.collection, mutation.id);
      }
    }
  }

  stats(): RecordCacheStats {
    return {
      entries: this.entries.size,
      itemEntries: this.totalCount - this.entries.size,
      totalCount: this.totalCount,
      bytes: this.bytes,
      maxEntries: this.maxEntries,
      maxBytes: this.maxBytes,
      hits: this.hits,
      misses: this.misses,
      evictions: this.evictions,
    };
  }
}

export interface PrimaryReadGatewayOptions {
  readonly exclusive?: boolean;
  readonly cache?: RecordCache;
  readonly cacheOptions?: RecordCacheOptions;
}

/**
 * Always routes reads to the current Primary backend's `reader`, backed by `RecordCache`.
 * - `exclusive: true`: O(1) in-memory cache hits with zero backend round-trips.
 * - `exclusive: false`: validates `reader.dataVersion(streamKey)` (or revision fallback) before
 *   serving cached entries, invalidating the affected domain on external writes.
 */
export class PrimaryReadGateway {
  readonly cache: RecordCache;
  readonly exclusive: boolean;
  private readonly streamDataVersions = new Map<StreamKey, number>();
  private primaryGeneration = 0;
  private readonly streamWriteGenerations = new Map<StreamKey, number>();

  constructor(
    private readonly getPrimaryReader: () => StorageBackendReader,
    options: PrimaryReadGatewayOptions = {},
  ) {
    this.exclusive = options.exclusive ?? true;
    this.cache = options.cache ?? new RecordCache(options.cacheOptions);
  }

  get reader(): StorageBackendReader {
    return this.getPrimaryReader();
  }

  private getStreamWriteGeneration(streamKey: StreamKey): number {
    return this.streamWriteGenerations.get(streamKey) ?? 0;
  }

  /**
   * Returns a monotonic per-stream version token combining `primaryGeneration` and
   * per-stream `writeGeneration` for O(1) OCC range-read conflict detection.
   */
  getStreamWriteVersion(streamKey: StreamKey): string {
    return `${this.primaryGeneration}:${this.getStreamWriteGeneration(streamKey)}`;
  }

  private bumpStreamWriteGeneration(streamKey: StreamKey): void {
    this.streamWriteGenerations.set(streamKey, this.getStreamWriteGeneration(streamKey) + 1);
  }

  private isGenerationCurrent(
    streamKey: StreamKey,
    capturedPrimaryGen: number,
    capturedWriteGen: number,
  ): boolean {
    return (
      this.primaryGeneration === capturedPrimaryGen &&
      this.getStreamWriteGeneration(streamKey) === capturedWriteGen
    );
  }

  private async validateStreamVersion(
    reader: StorageBackendReader,
    streamKey: StreamKey,
  ): Promise<boolean> {
    if (this.exclusive) return true;
    if (!reader.dataVersion) return false;
    const primaryGen = this.primaryGeneration;
    const writeGen = this.getStreamWriteGeneration(streamKey);
    const current = await reader.dataVersion(streamKey);
    if (!this.isGenerationCurrent(streamKey, primaryGen, writeGen)) {
      return false;
    }
    const previous = this.streamDataVersions.get(streamKey);
    if (previous !== undefined && previous !== current) {
      this.cache.clearDomain(streamKey);
    }
    this.streamDataVersions.set(streamKey, current);
    return previous !== undefined && previous === current;
  }

  private async fetchAndCache(
    reader: StorageBackendReader,
    scope: RecordScope,
    collection: string,
    id: string,
    streamKey: StreamKey,
  ): Promise<{
    readonly raw: { readonly revision: number; readonly json: string } | null;
    readonly cached: boolean;
  }> {
    const primaryGen = this.primaryGeneration;
    const writeGen = this.getStreamWriteGeneration(streamKey);
    // Capture dataVersion before reading so a concurrent external write cannot pin a stale copy.
    const versionBefore =
      !this.exclusive && reader.dataVersion ? await reader.dataVersion(streamKey) : undefined;
    let raw: { readonly revision: number; readonly json: string } | null;
    if (reader.records.getRaw) {
      raw = await reader.records.getRaw(scope, collection, id);
    } else {
      const record = await reader.records.get(scope, collection, id);
      raw = record ? { revision: record.revision, json: JSON.stringify(record.value) } : null;
    }
    if (!this.isGenerationCurrent(streamKey, primaryGen, writeGen)) {
      return { raw, cached: false };
    }
    if (versionBefore !== undefined) {
      const prev = this.streamDataVersions.get(streamKey);
      if (prev !== undefined && prev !== versionBefore) {
        this.cache.clearDomain(streamKey);
      }
      this.streamDataVersions.set(streamKey, versionBefore);
    }
    if (!raw) {
      this.cache.delete(scope, collection, id);
      return { raw: null, cached: false };
    }
    this.cache.setRaw(scope, collection, id, raw.revision, raw.json);
    return { raw, cached: true };
  }

  async getRecord<T = JsonValue>(
    scope: RecordScope,
    collection: string,
    id: string,
  ): Promise<StoredRecord<T> | null> {
    const reader = this.getPrimaryReader();
    const streamKey = resolveRecordStreamKey(scope, collection);
    if (this.exclusive) {
      const cached = this.cache.get<T>(scope, collection, id);
      if (cached) return cached;
    } else if (reader.dataVersion) {
      const stillValid = await this.validateStreamVersion(reader, streamKey);
      if (stillValid) {
        const cached = this.cache.get<T>(scope, collection, id);
        if (cached) return cached;
      }
    } else {
      const cached = this.cache.getRaw(scope, collection, id);
      if (cached) {
        const primaryGen = this.primaryGeneration;
        const writeGen = this.getStreamWriteGeneration(streamKey);
        const currentRevision = await reader.records.getRevision(scope, collection, id);
        if (currentRevision === cached.revision) {
          return { id, revision: cached.revision, value: JSON.parse(cached.json) as T };
        }
        if (this.isGenerationCurrent(streamKey, primaryGen, writeGen)) {
          this.cache.delete(scope, collection, id);
        }
        if (currentRevision === null) return null;
      }
    }
    const { raw: fetched } = await this.fetchAndCache(reader, scope, collection, id, streamKey);
    if (!fetched) return null;
    return {
      id,
      revision: fetched.revision,
      value: JSON.parse(fetched.json) as T,
    };
  }

  async getRecordItem<T, R>(
    scope: RecordScope,
    collection: string,
    id: string,
    selector: (value: T, key: string) => R,
    itemKey: string,
  ): Promise<StoredRecord<R> | null> {
    const reader = this.getPrimaryReader();
    const streamKey = resolveRecordStreamKey(scope, collection);
    if (this.exclusive) {
      const cached = this.cache.getItem(scope, collection, id, selector, itemKey);
      if (cached) return cached;
    } else if (reader.dataVersion) {
      const stillValid = await this.validateStreamVersion(reader, streamKey);
      if (stillValid) {
        const cached = this.cache.getItem(scope, collection, id, selector, itemKey);
        if (cached) return cached;
      }
    } else {
      const cached = this.cache.getRaw(scope, collection, id);
      if (cached) {
        const primaryGen = this.primaryGeneration;
        const writeGen = this.getStreamWriteGeneration(streamKey);
        const currentRevision = await reader.records.getRevision(scope, collection, id);
        if (currentRevision === cached.revision) {
          const fromCache = this.cache.getItem(scope, collection, id, selector, itemKey);
          if (fromCache) return fromCache;
          // Entry was evicted from LRU while getRevision() was awaiting; project from local copy.
          return {
            id,
            revision: cached.revision,
            value: selector(JSON.parse(cached.json) as T, itemKey),
          };
        }
        if (this.isGenerationCurrent(streamKey, primaryGen, writeGen)) {
          this.cache.delete(scope, collection, id);
        }
        if (currentRevision === null) return null;
      }
    }
    const { raw: fetched, cached } = await this.fetchAndCache(
      reader,
      scope,
      collection,
      id,
      streamKey,
    );
    if (!fetched) return null;
    if (cached) {
      const fromCache = this.cache.getItem(scope, collection, id, selector, itemKey);
      if (fromCache) return fromCache;
    }
    // Entry exceeded cache maxBytes or read raced with a newer write; project directly from fetched JSON.
    return {
      id,
      revision: fetched.revision,
      value: selector(JSON.parse(fetched.json) as T, itemKey),
    };
  }

  async canReuseRecord(
    scope: RecordScope,
    collection: string,
    id: string,
    revision: number,
  ): Promise<boolean> {
    const reader = this.getPrimaryReader();
    const streamKey = resolveRecordStreamKey(scope, collection);
    if (this.exclusive) {
      const cached = this.cache.getRaw(scope, collection, id);
      if (cached) return cached.revision === revision;
    } else if (reader.dataVersion) {
      const stillValid = await this.validateStreamVersion(reader, streamKey);
      if (stillValid) {
        const cached = this.cache.getRaw(scope, collection, id);
        if (cached) return cached.revision === revision;
      }
    }
    const currentRevision = await reader.records.getRevision(scope, collection, id);
    return currentRevision === revision;
  }

  async getManyRecords<T = JsonValue>(
    scope: RecordScope,
    collection: string,
    ids: readonly string[],
  ): Promise<StoredRecord<T>[]> {
    if (ids.length === 0) return [];
    const reader = this.getPrimaryReader();
    const streamKey = resolveRecordStreamKey(scope, collection);
    const canUseCache = this.exclusive || (await this.validateStreamVersion(reader, streamKey));
    const found = new Map<string, StoredRecord<T>>();
    const missing: string[] = [];
    const missingSet = new Set<string>();
    if (canUseCache) {
      for (const id of ids) {
        if (found.has(id) || missingSet.has(id)) continue;
        const cached = this.cache.get<T>(scope, collection, id);
        if (cached) {
          found.set(id, cached);
        } else {
          missingSet.add(id);
          missing.push(id);
        }
      }
    } else {
      for (const id of ids) {
        if (missingSet.has(id)) continue;
        missingSet.add(id);
        missing.push(id);
      }
    }
    if (missing.length > 0) {
      const primaryGen = this.primaryGeneration;
      const writeGen = this.getStreamWriteGeneration(streamKey);
      const versionBefore =
        !this.exclusive && reader.dataVersion ? await reader.dataVersion(streamKey) : undefined;
      const fetched = await reader.records.getMany<T>(scope, collection, missing);
      const canPopulateCache = this.isGenerationCurrent(streamKey, primaryGen, writeGen);
      if (canPopulateCache && versionBefore !== undefined) {
        const prev = this.streamDataVersions.get(streamKey);
        if (prev !== undefined && prev !== versionBefore) {
          this.cache.clearDomain(streamKey);
        }
        this.streamDataVersions.set(streamKey, versionBefore);
      }
      for (const record of fetched) {
        if (canPopulateCache) {
          this.cache.setRaw(
            scope,
            collection,
            record.id,
            record.revision,
            JSON.stringify(record.value),
          );
        }
        found.set(record.id, {
          id: record.id,
          revision: record.revision,
          value: structuredClone(record.value),
        });
      }
    }
    const ordered: StoredRecord<T>[] = [];
    const emitted = new Set<string>();
    for (const id of ids) {
      const record = found.get(id);
      if (!record) continue;
      if (!emitted.has(id)) {
        emitted.add(id);
        ordered.push(record);
      } else {
        // Return an independent copy if the caller requested duplicate IDs.
        ordered.push({
          id: record.id,
          revision: record.revision,
          value: structuredClone(record.value),
        });
      }
    }
    return ordered;
  }

  applyBatch(batch: LogicalMutationBatch): void {
    this.bumpStreamWriteGeneration(batch.streamKey);
    for (const mutation of batch.mutations) {
      if (mutation.op === 'record.put' || mutation.op === 'record.delete') {
        const recStreamKey = resolveRecordStreamKey(mutation.scope, mutation.collection);
        if (recStreamKey !== batch.streamKey) {
          this.bumpStreamWriteGeneration(recStreamKey);
        }
      }
    }
    this.cache.applyBatch(batch);
  }

  /** Clears every cached record for `streamKey` and fences in-flight reads on that stream. */
  clearDomain(streamKey: StreamKey): number {
    this.bumpStreamWriteGeneration(streamKey);
    this.streamDataVersions.delete(streamKey);
    return this.cache.clearDomain(streamKey);
  }

  /** Clears cached records and tracked data versions (MUST be called on `switchPrimary`). */
  clearCache(): void {
    this.primaryGeneration += 1;
    this.streamWriteGenerations.clear();
    this.cache.clear();
    this.streamDataVersions.clear();
  }
}
