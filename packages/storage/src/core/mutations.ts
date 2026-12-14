import type { JsonValue } from '@hi-harness/contracts';
import type {
  RecordScope,
  RecordStreamDomain,
  StorageStreamDomain,
  StreamKey,
} from './stream-key.js';

export const LOGICAL_ENTITY_TYPES = [
  // Generic outbox
  'outbox',
  // Accounts (shared.sqlite)
  'account',
  'account_profile',
  'account_avatar',
  'account_session',
  'guest_space',
  // Planning: Goals / Tasks / GoalProgress (pa-main.sqlite)
  'goal',
  'goal_session',
  'task',
  'task_confirmation',
  'goal_progress',
  // Memory & Recent Memory & Recent JSONL (pa-memory.sqlite)
  'memory_document',
  'memory_operation',
  'memory_chunk',
  'memory_vector',
  'memory_graph',
  'memory_job',
  'memory_link',
  'memory_graph_setting',
  'recent_message',
  'recent_window',
  'recent_jsonl_import',
  'recent_jsonl_chunk',
  // Stats: Model Usage & Prompt Captures (pa-main.sqlite)
  'model_usage',
  'prompt_capture_setting',
  'prompt_capture',
] as const;

export type LogicalEntityType = (typeof LOGICAL_ENTITY_TYPES)[number];

const LOGICAL_ENTITY_TYPE_SET: ReadonlySet<string> = new Set(LOGICAL_ENTITY_TYPES);

export function isLogicalEntityType(value: string): value is LogicalEntityType {
  return LOGICAL_ENTITY_TYPE_SET.has(value);
}

const ENTITY_STREAM_DOMAINS: Readonly<Record<LogicalEntityType, StorageStreamDomain>> = {
  outbox: 'main',
  account: 'shared',
  account_profile: 'shared',
  account_avatar: 'shared',
  account_session: 'shared',
  guest_space: 'shared',
  goal: 'planning',
  goal_session: 'planning',
  task: 'planning',
  task_confirmation: 'planning',
  goal_progress: 'planning',
  memory_document: 'memory',
  memory_operation: 'memory',
  memory_chunk: 'memory',
  memory_vector: 'memory',
  memory_graph: 'memory',
  memory_job: 'memory',
  memory_link: 'memory',
  memory_graph_setting: 'memory',
  recent_message: 'memory',
  recent_window: 'memory',
  recent_jsonl_import: 'memory',
  recent_jsonl_chunk: 'memory',
  model_usage: 'stats',
  prompt_capture_setting: 'stats',
  prompt_capture: 'stats',
};

export function resolveEntityStreamDomain(
  entityType: LogicalEntityType,
  agentId?: string,
): StorageStreamDomain {
  if (entityType === 'outbox' && agentId === '') return 'shared';
  return ENTITY_STREAM_DOMAINS[entityType];
}

export interface EntityScope {
  readonly tenantId?: string;
  readonly accountId?: string;
  readonly agentId?: string;
}

export type EntityKey = string | readonly (string | number)[];

export interface RecordPutMutation {
  readonly op: 'record.put';
  readonly scope: RecordScope;
  readonly streamDomain: RecordStreamDomain;
  readonly collection: string;
  readonly id: string;
  readonly revision: number;
  /** Enforced on Primary OCC writes; Peer replays apply final state idempotently. */
  readonly expectedRevision?: number | null;
  readonly value: JsonValue;
}

export interface RecordDeleteMutation {
  readonly op: 'record.delete';
  readonly scope: RecordScope;
  readonly streamDomain: RecordStreamDomain;
  readonly collection: string;
  readonly id: string;
}

export interface EntityPutMutation {
  readonly op: 'entity.put';
  readonly entityType: LogicalEntityType;
  readonly scope: EntityScope;
  readonly key: EntityKey;
  readonly state: Readonly<Record<string, unknown>>;
  readonly blobs?: Readonly<Record<string, Uint8Array>>;
}

export type EntityDeleteTarget =
  | { readonly kind: 'key'; readonly key: EntityKey }
  | { readonly kind: 'parent'; readonly parentKey: EntityKey }
  | { readonly kind: 'before'; readonly field: string; readonly cutoff: string };

export interface EntityDeleteMutation {
  readonly op: 'entity.delete';
  readonly entityType: LogicalEntityType;
  readonly scope: EntityScope;
  readonly target: EntityDeleteTarget;
  /** Optional principal ownership hint for principal-scoped cache/version invalidation. */
  readonly ownerPrincipalId?: string;
}

/** Exactly 4 deterministic final-state mutation primitives (100% idempotent on serial replay). */
export type LogicalMutation =
  | RecordPutMutation
  | RecordDeleteMutation
  | EntityPutMutation
  | EntityDeleteMutation;

export interface LogicalMutationBatch {
  readonly batchId: string;
  /** Every mutation in a batch targets one streamKey (1 batch = 1 StreamLock = 1 local atomic tx). */
  readonly streamKey: StreamKey;
  readonly committedAt: string;
  readonly mutations: readonly LogicalMutation[];
}

interface SerializedBlobEnvelope {
  readonly __hhBlobBase64: string;
}

function estimateValueBytes(value: unknown): number {
  if (value === null || value === undefined) return 4;
  switch (typeof value) {
    case 'boolean':
      return value ? 4 : 5;
    case 'number':
      return 8;
    case 'string':
      return Buffer.byteLength(value, 'utf8') + 2;
    case 'bigint':
      return value.toString().length + 2;
    case 'object': {
      if (value instanceof Uint8Array) return value.byteLength;
      if (Array.isArray(value)) {
        let total = 2;
        for (let i = 0; i < value.length; i++) {
          total += estimateValueBytes(value[i]) + 1;
        }
        return total;
      }
      let total = 2;
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        if (v === undefined) continue;
        total += Buffer.byteLength(k, 'utf8') + 4 + estimateValueBytes(v);
      }
      return total;
    }
    default:
      return 0;
  }
}

function estimateScopeBytes(scope: EntityScope): number {
  return (
    (scope.tenantId ? Buffer.byteLength(scope.tenantId, 'utf8') : 0) +
    (scope.accountId ? Buffer.byteLength(scope.accountId, 'utf8') : 0) +
    (scope.agentId ? Buffer.byteLength(scope.agentId, 'utf8') : 0) +
    32
  );
}

function estimateKeyBytes(key: EntityKey): number {
  if (typeof key === 'string') return Buffer.byteLength(key, 'utf8') + 2;
  let total = 2;
  for (const part of key) {
    total += typeof part === 'string' ? Buffer.byteLength(part, 'utf8') + 3 : 9;
  }
  return total;
}

function estimateMutationBytes(mutation: LogicalMutation): number {
  switch (mutation.op) {
    case 'record.put':
      return (
        64 +
        estimateScopeBytes(mutation.scope) +
        Buffer.byteLength(mutation.collection, 'utf8') +
        Buffer.byteLength(mutation.id, 'utf8') +
        estimateValueBytes(mutation.value)
      );
    case 'record.delete':
      return (
        48 +
        estimateScopeBytes(mutation.scope) +
        Buffer.byteLength(mutation.collection, 'utf8') +
        Buffer.byteLength(mutation.id, 'utf8')
      );
    case 'entity.put': {
      let total =
        64 +
        Buffer.byteLength(mutation.entityType, 'utf8') +
        estimateScopeBytes(mutation.scope) +
        estimateKeyBytes(mutation.key) +
        estimateValueBytes(mutation.state);
      if (mutation.blobs) {
        for (const [blobKey, bytes] of Object.entries(mutation.blobs)) {
          total += Buffer.byteLength(blobKey, 'utf8') + bytes.byteLength + 16;
        }
      }
      return total;
    }
    case 'entity.delete': {
      let targetBytes = 16;
      if (mutation.target.kind === 'key') {
        targetBytes += estimateKeyBytes(mutation.target.key);
      } else if (mutation.target.kind === 'parent') {
        targetBytes += estimateKeyBytes(mutation.target.parentKey);
      } else {
        targetBytes +=
          Buffer.byteLength(mutation.target.field, 'utf8') +
          Buffer.byteLength(mutation.target.cutoff, 'utf8') +
          8;
      }
      return (
        48 +
        Buffer.byteLength(mutation.entityType, 'utf8') +
        estimateScopeBytes(mutation.scope) +
        targetBytes
      );
    }
  }
}

/** Deterministic UTF-8 byte-size estimate for memory budgeting and disk spill thresholds. */
export function estimateBatchBytes(batch: LogicalMutationBatch): number {
  let total =
    48 +
    Buffer.byteLength(batch.batchId, 'utf8') +
    Buffer.byteLength(batch.streamKey, 'utf8') +
    Buffer.byteLength(batch.committedAt, 'utf8');
  for (const mutation of batch.mutations) {
    total += estimateMutationBytes(mutation);
  }
  return total;
}

function encodeBlobs(
  blobs: Readonly<Record<string, Uint8Array>>,
): Record<string, SerializedBlobEnvelope> {
  const encoded: Record<string, SerializedBlobEnvelope> = {};
  for (const [key, bytes] of Object.entries(blobs)) {
    encoded[key] = {
      __hhBlobBase64: Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString(
        'base64',
      ),
    };
  }
  return encoded;
}

function decodeBlobs(raw: unknown): Record<string, Uint8Array> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Invalid serialized mutation blobs');
  }
  const decoded: Record<string, Uint8Array> = {};
  for (const [key, entry] of Object.entries(raw as Record<string, unknown>)) {
    if (
      !entry ||
      typeof entry !== 'object' ||
      typeof (entry as SerializedBlobEnvelope).__hhBlobBase64 !== 'string'
    ) {
      throw new Error(`Invalid serialized blob entry for key "${key}"`);
    }
    const buf = Buffer.from((entry as SerializedBlobEnvelope).__hhBlobBase64, 'base64');
    decoded[key] = new Uint8Array(
      buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength),
    );
  }
  return decoded;
}

/**
 * Serializes a LogicalMutationBatch to a single-line JSON string (NDJSON-safe),
 * encoding `entity.put.blobs` Uint8Array payloads as tagged base64 envelopes without
 * mutating or colliding with arbitrary JSON values in `record.put.value`.
 */
export function serializeMutationBatch(batch: LogicalMutationBatch): string {
  const wireMutations = batch.mutations.map((mutation) => {
    if (mutation.op === 'entity.put' && mutation.blobs !== undefined) {
      return {
        ...mutation,
        blobs: encodeBlobs(mutation.blobs),
      };
    }
    return mutation;
  });
  return JSON.stringify({
    batchId: batch.batchId,
    streamKey: batch.streamKey,
    committedAt: batch.committedAt,
    mutations: wireMutations,
  });
}

function clonePlainValue<T>(value: T): T {
  if (value === null || value === undefined || typeof value !== 'object') {
    return value;
  }
  if (value instanceof Uint8Array) {
    return new Uint8Array(value) as unknown as T;
  }
  if (Array.isArray(value)) {
    return value.map((item) => clonePlainValue(item)) as unknown as T;
  }
  const cloned: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (v !== undefined) {
      cloned[k] = clonePlainValue(v);
    }
  }
  return cloned as T;
}

function cloneEntityKey(key: EntityKey): EntityKey {
  return typeof key === 'string' ? key : [...key];
}

function cloneBlobs(blobs: Readonly<Record<string, Uint8Array>>): Record<string, Uint8Array> {
  const copy: Record<string, Uint8Array> = {};
  for (const [key, bytes] of Object.entries(blobs)) {
    copy[key] = new Uint8Array(bytes);
  }
  return copy;
}

function cloneMutation(mutation: LogicalMutation): LogicalMutation {
  switch (mutation.op) {
    case 'record.put':
      return {
        op: 'record.put',
        scope: { ...mutation.scope },
        streamDomain: mutation.streamDomain,
        collection: mutation.collection,
        id: mutation.id,
        revision: mutation.revision,
        ...(mutation.expectedRevision !== undefined
          ? { expectedRevision: mutation.expectedRevision }
          : {}),
        value: clonePlainValue(mutation.value),
      };
    case 'record.delete':
      return {
        op: 'record.delete',
        scope: { ...mutation.scope },
        streamDomain: mutation.streamDomain,
        collection: mutation.collection,
        id: mutation.id,
      };
    case 'entity.put':
      return {
        op: 'entity.put',
        entityType: mutation.entityType,
        scope: { ...mutation.scope },
        key: cloneEntityKey(mutation.key),
        state: clonePlainValue(mutation.state),
        ...(mutation.blobs !== undefined ? { blobs: cloneBlobs(mutation.blobs) } : {}),
      };
    case 'entity.delete':
      return {
        op: 'entity.delete',
        entityType: mutation.entityType,
        scope: { ...mutation.scope },
        target:
          mutation.target.kind === 'key'
            ? { kind: 'key', key: cloneEntityKey(mutation.target.key) }
            : mutation.target.kind === 'parent'
              ? { kind: 'parent', parentKey: cloneEntityKey(mutation.target.parentKey) }
              : {
                  kind: 'before',
                  field: mutation.target.field,
                  cutoff: mutation.target.cutoff,
                },
        ...(mutation.ownerPrincipalId !== undefined
          ? { ownerPrincipalId: mutation.ownerPrincipalId }
          : {}),
      };
  }
}

/**
 * Returns a fully owned deep snapshot of `batch`, cloning JSON payloads and copying
 * `Uint8Array` views so caller mutations after `commit()` / `enqueue()` can never
 * corrupt Primary writes, RecordCache entries, or queued Peer replication batches.
 */
export function cloneMutationBatch(batch: LogicalMutationBatch): LogicalMutationBatch {
  return {
    batchId: batch.batchId,
    streamKey: batch.streamKey,
    committedAt: batch.committedAt,
    mutations: batch.mutations.map(cloneMutation),
  };
}

/** Parses an already-JSON-decoded object into a validated `LogicalMutationBatch`, restoring Uint8Array blobs. */
export function parseMutationBatchObject(parsed: unknown): LogicalMutationBatch {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Invalid serialized LogicalMutationBatch');
  }
  const candidate = parsed as Record<string, unknown>;
  if (
    typeof candidate['batchId'] !== 'string' ||
    typeof candidate['streamKey'] !== 'string' ||
    typeof candidate['committedAt'] !== 'string' ||
    !Array.isArray(candidate['mutations'])
  ) {
    throw new Error('Malformed LogicalMutationBatch envelope');
  }
  const mutations: LogicalMutation[] = candidate['mutations'].map((rawMutation: unknown) => {
    if (!rawMutation || typeof rawMutation !== 'object' || Array.isArray(rawMutation)) {
      throw new Error('Malformed LogicalMutation entry');
    }
    const item = rawMutation as Record<string, unknown>;
    const op = item['op'];
    if (op === 'entity.put') {
      if (typeof item['entityType'] !== 'string' || !isLogicalEntityType(item['entityType'])) {
        throw new Error(`Unknown logical entityType: ${String(item['entityType'])}`);
      }
      if (item['blobs'] !== undefined) {
        return {
          ...(item as unknown as Omit<EntityPutMutation, 'blobs'>),
          blobs: decodeBlobs(item['blobs']),
        };
      }
      return item as unknown as EntityPutMutation;
    }
    if (op === 'entity.delete') {
      if (typeof item['entityType'] !== 'string' || !isLogicalEntityType(item['entityType'])) {
        throw new Error(`Unknown logical entityType: ${String(item['entityType'])}`);
      }
      return item as unknown as EntityDeleteMutation;
    }
    if (op === 'record.put' || op === 'record.delete') {
      return item as unknown as RecordPutMutation | RecordDeleteMutation;
    }
    throw new Error(`Unknown logical mutation op: ${String(op)}`);
  });
  return {
    batchId: candidate['batchId'],
    streamKey: candidate['streamKey'] as StreamKey,
    committedAt: candidate['committedAt'],
    mutations,
  };
}

/** Deserializes a batch produced by `serializeMutationBatch`, restoring Uint8Array blobs. */
export function deserializeMutationBatch(serialized: string): LogicalMutationBatch {
  return parseMutationBatchObject(JSON.parse(serialized));
}
