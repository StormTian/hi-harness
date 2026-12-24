import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import {
  ApplicationError,
  assertAccountScope,
  assertDataScope,
  type AccountRequestContext,
  type ConversationHistoryQuery,
  type EventTarget,
  type JsonValue,
  type Page,
  type PageQuery,
  type RequestContext,
} from '@hi-harness/contracts';
import type {
  ConversationRowQuery,
  EventDeliveryMetadata,
  EventInboxMetadata,
  StorageService,
  StorageTransaction,
  StorageTransactionOptions,
  StoredRecord,
} from '../api.js';
import type { LogicalMutation, LogicalMutationBatch } from '../core/mutations.js';
import type { MultiWriteExecutor } from '../core/multi-write-executor.js';
import type { PrimaryReadGateway } from '../core/read-gateway.js';
import { KeyedSerialQueue } from '../core/serial-queue.js';
import {
  agentStreamKey,
  resolveRecordStreamDomain,
  resolveRecordStreamKey,
  sharedStreamKey,
  type RecordScope,
  type RecordStreamDomain,
  type StreamKey,
} from '../core/stream-key.js';
import type { StreamLockManager } from '../core/stream-lock.js';

export interface RecorderTransaction extends StorageTransaction {
  /**
   * Pessimistic read track: acquires `StreamLock(streamKey)` before reading the record
   * and holds it through commit (or abort).
   */
  getForUpdate?<T>(collection: string, id: string): Promise<StoredRecord<T> | null>;
}

export interface TransactionRecorderCallOptions extends StorageTransactionOptions {
  /** Acquire `StreamLock(pessimisticStreamKey)` up front before running the callback. */
  readonly pessimisticStreamKey?: StreamKey;
  /**
   * Concurrency isolation mode for `transaction()` / `accountTransaction()`:
   * - `'serialized'` (default): serializes concurrent transactions on the target stream FIFO
   *   (`shared`, `pa:<scope>:main`, or `pa:<scope>:events`) without spurious in-process conflicts.
   * - `'occ'`: lock-free optimistic execution relying on commit-time ReadSet validation.
   */
  readonly isolation?: 'serialized' | 'occ';
}

export interface TransactionRecorderDeps {
  readonly readGateway: PrimaryReadGateway;
  readonly locks: StreamLockManager;
  readonly multiWrite: MultiWriteExecutor;
  readonly now?: () => string;
}

interface ReadSetEntry {
  readonly streamKey: StreamKey;
  readonly collection: string;
  readonly id: string;
  readonly revision: number | null;
}

type BufferedWrite =
  | {
      readonly kind: 'put';
      readonly streamKey: StreamKey;
      readonly streamDomain: RecordStreamDomain;
      readonly collection: string;
      readonly id: string;
      readonly revision: number;
      readonly hadDelete: boolean;
      readonly initialBaselineRevision: number | null;
      readonly valueJson: string;
    }
  | {
      readonly kind: 'delete';
      readonly streamKey: StreamKey;
      readonly streamDomain: RecordStreamDomain;
      readonly collection: string;
      readonly id: string;
    }
  | {
      readonly kind: 'outbox';
      readonly streamKey: StreamKey;
      readonly streamDomain: RecordStreamDomain;
      readonly id: string;
      readonly destination: string;
      readonly payload: JsonValue;
      readonly revision: number;
      readonly hadDelete: boolean;
      readonly valueJson: string;
    };

function bufferKey(collection: string, id: string): string {
  return `${collection}\0${id}`;
}

function eventTargetKey(target: EventTarget): string {
  return JSON.stringify([target.type, target.id]);
}

function compareInboxTuple(a: readonly [string, string], b: readonly [string, string]): number {
  if (a[0] !== b[0]) return a[0] < b[0] ? -1 : 1;
  return a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0;
}

interface ParsedDeliveryEntry {
  readonly delivery?: { readonly target?: EventTarget };
  readonly eventIds?: readonly string[];
  readonly state?: 'queued' | 'pending';
}

interface ParsedInboxEntry {
  readonly eventId?: string;
  readonly target?: EventTarget;
  readonly group?: { readonly batchId: string; readonly index: number };
  readonly tag?: 'do' | 'wait';
  readonly enqueuedAt?: string;
}

const CONVERSATION_ROW_COLLECTIONS: Readonly<Record<ConversationRowQuery['kind'], string>> = {
  creations: 'conversation-creations',
  views: 'conversation-views',
  messages: 'conversation-messages',
  work: 'conversation-work',
  deliveries: 'conversation-deliveries',
  runs: 'conversation-run-index',
  changes: 'conversation-changes',
};

function parseStoredTimeMs(value: unknown): number | null {
  if (typeof value !== 'string' || !/^[0-9]/.test(value)) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function asRecordObject(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function matchesConversationRowPredicate(
  query: ConversationRowQuery,
  id: string,
  value: unknown,
  extras: {
    readonly deliveryConversationMessageIds?: ReadonlySet<string>;
    readonly associatedWorkRunIds?: ReadonlySet<string>;
    readonly isLatestWorkInConversation?: boolean;
    readonly isAfterHistoryExceptionsId?: boolean;
  } = {},
): boolean {
  switch (query.kind) {
    case 'creations': {
      return typeof value === 'string' && query.conversationIds.includes(value);
    }

    case 'views': {
      const obj = asRecordObject(value);
      if (!obj) return false;
      const purpose = typeof obj['purpose'] === 'string' ? obj['purpose'] : 'main';
      if (query.recentSidechats) {
        const { before, onlyId, archived } = query.recentSidechats;
        const isArchived = obj['sidechatArchived'] === true || obj['sidechatArchived'] === 1;
        if (
          obj['purpose'] !== 'history' ||
          (archived === true ? !isArchived : isArchived) ||
          obj['sidechatOrigin'] === 'external'
        ) {
          return false;
        }
        if (onlyId && id !== onlyId) return false;
        if (before) {
          const createdAt = obj['createdAt'];
          if (
            typeof createdAt !== 'string' ||
            createdAt > before.createdAt ||
            (createdAt === before.createdAt && id <= before.id)
          ) {
            return false;
          }
        }
      }
      if (query.main && (purpose === 'goal' || purpose === 'history')) return false;
      if (query.goalId !== undefined && obj['goalId'] !== query.goalId) return false;
      if (query.history) {
        const hs = asRecordObject(obj['historySession']);
        if (
          purpose !== 'history' ||
          hs?.['profileId'] !== query.history.profileId ||
          hs?.['nativeSessionId'] !== query.history.nativeSessionId
        ) {
          return false;
        }
      }
      return true;
    }

    case 'messages': {
      const obj = asRecordObject(value);
      if (!obj) return false;
      if (query.conversationId !== undefined && obj['conversationId'] !== query.conversationId) {
        return false;
      }
      if (query.messageId !== undefined && obj['messageId'] !== query.messageId) return false;
      if (query.originRunId !== undefined && obj['originRunId'] !== query.originRunId) {
        return false;
      }
      if (query.afterSeq !== undefined) {
        if (typeof obj['seq'] !== 'number' || obj['seq'] <= query.afterSeq) return false;
      }
      if (query.throughSeq !== undefined) {
        if (typeof obj['seq'] !== 'number' || obj['seq'] > query.throughSeq) return false;
      }
      if (query.human || query.latestHumanAt) {
        if (obj['role'] !== 'user' || (obj['origin'] !== null && obj['origin'] !== undefined)) {
          return false;
        }
      }
      if (
        (query.eventDecision || query.outputReview || query.excludeTranscriptOnly) &&
        obj['transcriptOnly'] === true
      )
        return false;
      if (query.eventDecision || query.outputReview) {
        const sourceRef = typeof obj['sourceRef'] === 'string' ? obj['sourceRef'] : '';
        const allowed =
          obj['role'] !== 'system' ||
          sourceRef.startsWith('goal:') ||
          sourceRef.startsWith('speak:') ||
          (query.outputReview && sourceRef.startsWith('output-digest:'));
        if (!allowed) return false;
      }
      if (query.cardResponses) {
        if (obj['cardResponse'] === null || obj['cardResponse'] === undefined) return false;
        if (query.cardResponseRunIds) {
          const cardResponse = asRecordObject(obj['cardResponse']);
          const runId = typeof cardResponse?.['runId'] === 'string' ? cardResponse['runId'] : '';
          if (!query.cardResponseRunIds.includes(runId)) return false;
        }
      }
      if (query.sourceRef !== undefined && obj['sourceRef'] !== query.sourceRef) return false;
      if (query.steeringRunId !== undefined) {
        const steering = asRecordObject(obj['steering']);
        if (steering?.['runId'] !== query.steeringRunId) return false;
      }
      if (query.requestRunId !== undefined) {
        const req = asRecordObject(obj['userInputRequest']);
        if (req?.['runId'] !== query.requestRunId) return false;
        if (query.requestId !== undefined && req?.['requestId'] !== query.requestId) return false;
      }
      if (query.replyRunId !== undefined) {
        const rep = asRecordObject(obj['userInputReply']);
        if (rep?.['runId'] !== query.replyRunId) return false;
        if (query.requestId !== undefined && rep?.['requestId'] !== query.requestId) return false;
      }
      if (query.from !== undefined || query.to !== undefined) {
        const msgTime = parseStoredTimeMs(obj['createdAt']);
        const fromMs = query.from !== undefined ? Date.parse(query.from) : undefined;
        const toMs = query.to !== undefined ? Date.parse(query.to) : undefined;
        const timeMatched =
          msgTime !== null &&
          (fromMs === undefined || msgTime >= fromMs) &&
          (toMs === undefined || msgTime <= toMs);
        if (query.messageIds?.length) {
          const msgId = typeof obj['messageId'] === 'string' ? obj['messageId'] : '';
          if (!timeMatched && !query.messageIds.includes(msgId)) return false;
        } else if (!timeMatched) {
          return false;
        }
      } else if (query.messageIds) {
        const msgId = typeof obj['messageId'] === 'string' ? obj['messageId'] : '';
        if (!query.messageIds.includes(msgId)) return false;
      }
      return true;
    }

    case 'work': {
      const obj = asRecordObject(value);
      if (!obj) return false;
      const view = asRecordObject(obj['view']);
      if (query.conversationId !== undefined && view?.['conversationId'] !== query.conversationId) {
        return false;
      }
      const isUnfinished = obj['phase'] !== 'settled';
      if (query.unfinished && !isUnfinished) return false;
      const state = view?.['state'];
      const isNonterminal = state !== 'succeeded' && state !== 'failed' && state !== 'cancelled';
      if (query.nonterminal && !isNonterminal) return false;
      if (
        query.unresolvedOutcome &&
        state !== 'unknown_outcome' &&
        !(obj['outcomeUnconfirmed'] === true && view?.['runId'])
      )
        return false;
      if (query.historyExceptionsAfter !== undefined) {
        const isExceptional =
          (obj['background'] !== null && obj['background'] !== undefined) ||
          obj['outcomeUnconfirmed'] === true ||
          isUnfinished;
        if (!isExceptional && !(state === 'cancelled' && extras.isAfterHistoryExceptionsId)) {
          return false;
        }
      }
      if (query.schedule) {
        const key = obj['clientMessageId'];
        const prefix = 'schedule:' + query.schedule.id + ':';
        const trigger = asRecordObject(obj['trigger']);
        if (
          typeof key !== 'string' ||
          !key.startsWith(prefix) ||
          key >= prefix + (query.schedule.before ?? '~') ||
          !obj['background'] ||
          trigger?.['kind'] !== 'platform' ||
          trigger['sourceId'] !== key
        )
          return false;
      }
      if (query.clientMessageId !== undefined && obj['clientMessageId'] !== query.clientMessageId) {
        return false;
      }
      if (query.from !== undefined || query.to !== undefined) {
        const updatedTime = parseStoredTimeMs(view?.['updatedAt']);
        const fromMs = query.from !== undefined ? Date.parse(query.from) : undefined;
        const toMs = query.to !== undefined ? Date.parse(query.to) : undefined;
        if (
          updatedTime === null ||
          (fromMs !== undefined && updatedTime < fromMs) ||
          (toMs !== undefined && updatedTime > toMs)
        ) {
          return false;
        }
      }
      const messages = query.windowMessageIds ?? query.messageIds;
      const runs = query.windowMessageIds ?? query.runIds;
      const viewMessageId = typeof view?.['messageId'] === 'string' ? view['messageId'] : '';
      const viewRunId = typeof view?.['runId'] === 'string' ? view['runId'] : null;
      if (messages && !runs) {
        if (!messages.includes(viewMessageId)) return false;
      } else if (!messages && runs) {
        if (viewRunId === null || !runs.includes(viewRunId)) return false;
      } else if (messages && runs) {
        const matchedMessage = messages.includes(viewMessageId);
        const matchedRun = viewRunId !== null && runs.includes(viewRunId);
        const matchedWindow =
          Boolean(query.windowMessageIds) &&
          (isNonterminal || Boolean(extras.isLatestWorkInConversation));
        if (!matchedMessage && !matchedRun && !matchedWindow) return false;
      }
      return true;
    }

    case 'deliveries': {
      const obj = asRecordObject(value);
      if (!obj) return false;
      const msgId = typeof obj['messageId'] === 'string' ? obj['messageId'] : '';
      if (query.messageIds && !query.messageIds.includes(msgId)) return false;
      if (
        query.conversationId !== undefined &&
        !extras.deliveryConversationMessageIds?.has(msgId)
      ) {
        return false;
      }
      return true;
    }

    case 'runs': {
      if (query.conversationId !== undefined && value !== query.conversationId) return false;
      if (query.includeRunIds) {
        if (!query.includeRunIds.includes(id) && Boolean(extras.associatedWorkRunIds?.has(id))) {
          return false;
        }
      }
      return true;
    }

    case 'changes': {
      const afterKey = query.after.toString().padStart(16, '0');
      return id > afterKey;
    }
  }
}

async function acquireStreamLock(
  locks: StreamLockManager,
  streamKey: StreamKey,
): Promise<() => void> {
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  let acquired!: () => void;
  let rejectReady!: (error: unknown) => void;
  let wasAcquired = false;
  const ready = new Promise<void>((resolve, reject) => {
    acquired = () => {
      wasAcquired = true;
      resolve();
    };
    rejectReady = reject;
  });
  void locks
    .runExclusive(streamKey, async () => {
      acquired();
      await held;
    })
    .catch((error) => {
      if (!wasAcquired) {
        rejectReady(error);
      }
    });
  await ready;
  let released = false;
  return () => {
    if (!released) {
      released = true;
      release();
    }
  };
}

/**
 * Dual-track Read-Then-Write `StorageService` implementation:
 * - Default serialized track: queues transactions per `StreamKey` via `KeyedSerialQueue`
 *   (allowing same-stream nested reentrancy) while still committing through `StreamLockManager`.
 * - Opt-in OCC track (`isolation: 'occ'`): executes callback without queuing up front, tracking
 *   `ReadSet` and overlaying uncommitted writes in an in-memory `WriteBuffer`.
 * - Pessimistic track: acquires `StreamLock(streamKey)` before reading via
 *   `tx.getForUpdate(...)` or `options.pessimisticStreamKey`.
 * - Single-stream write guardrail rejects cross-stream writes fail-closed with
 *   `ApplicationError('invalid_request', 'cross_stream_write_unsupported')`.
 */
export class TransactionRecorder implements StorageService {
  private readonly readGateway: PrimaryReadGateway;
  private readonly locks: StreamLockManager;
  private readonly multiWrite: MultiWriteExecutor;
  private readonly now: () => string;
  private readonly streamQueues = new KeyedSerialQueue<StreamKey>();
  private readonly activeStreamChain = new AsyncLocalStorage<ReadonlySet<StreamKey>>();
  private readonly heldPessimisticStreams = new AsyncLocalStorage<Set<StreamKey>>();

  constructor(deps: TransactionRecorderDeps) {
    this.readGateway = deps.readGateway;
    this.locks = deps.locks;
    this.multiWrite = deps.multiWrite;
    this.now = deps.now ?? (() => new Date().toISOString());
  }

  readHistory(
    context: RequestContext,
    query: ConversationHistoryQuery,
    startedAt?: number,
  ): Promise<JsonValue> {
    assertDataScope(context.scope);
    return this.readGateway.reader.records.readHistory(context, query, startedAt);
  }

  async accountTransaction<T>(
    context: AccountRequestContext,
    operation: (transaction: RecorderTransaction) => Promise<T>,
    options?: TransactionRecorderCallOptions,
  ): Promise<T> {
    assertAccountScope(context.scope);
    const scope: RecordScope = {
      tenantId: context.scope.tenantId,
      accountId: context.scope.accountId,
      agentId: '',
    };
    return this.execute(scope, operation, {
      pessimisticStreamKey: 'shared',
      ...options,
    });
  }

  async transaction<T>(
    context: RequestContext,
    operation: (transaction: RecorderTransaction) => Promise<T>,
    options?: TransactionRecorderCallOptions,
  ): Promise<T> {
    assertDataScope(context.scope);
    const scope: RecordScope = {
      tenantId: context.scope.tenantId,
      accountId: context.scope.accountId,
      agentId: context.scope.agentId,
    };
    return this.execute(scope, operation, options);
  }

  private async execute<T>(
    recordScope: RecordScope,
    operation: (transaction: RecorderTransaction) => Promise<T>,
    options?: TransactionRecorderCallOptions,
  ): Promise<T> {
    const queueStreamKey: StreamKey =
      options?.pessimisticStreamKey ??
      (recordScope.agentId === ''
        ? sharedStreamKey()
        : agentStreamKey(
            {
              tenantId: recordScope.tenantId,
              accountId: recordScope.accountId,
              agentId: recordScope.agentId,
            },
            options?.stream ?? 'main',
          ));
    const enforcedStreamKey: StreamKey | null =
      options?.isolation === 'occ' ? null : queueStreamKey;
    const runAttempt = (): Promise<T> => {
      const pessimisticStream = options?.pessimisticStreamKey;
      if (pessimisticStream !== undefined) {
        if (this.heldPessimisticStreams.getStore()?.has(pessimisticStream)) {
          return Promise.reject(
            new ApplicationError(
              'internal',
              `nested_stream_lock: reentrant lock acquisition on stream "${pessimisticStream}"`,
            ),
          );
        }
        return this.locks.runExclusive(pessimisticStream, async () => {
          const token = { streamKey: pessimisticStream, active: true };
          try {
            return await this.executeAttempt(
              recordScope,
              operation,
              options,
              enforcedStreamKey,
              token,
            );
          } finally {
            token.active = false;
          }
        });
      }
      return this.executeAttempt(recordScope, operation, options, enforcedStreamKey, null);
    };

    const activeStreams = this.activeStreamChain.getStore();
    if (options?.isolation === 'occ' || activeStreams?.has(queueStreamKey)) {
      return runAttempt();
    }

    return this.streamQueues.run(queueStreamKey, () => {
      const nextActiveStreams = new Set(activeStreams ?? []);
      nextActiveStreams.add(queueStreamKey);
      return this.activeStreamChain.run(nextActiveStreams, runAttempt);
    });
  }

  private async executeAttempt<T>(
    recordScope: RecordScope,
    operation: (transaction: RecorderTransaction) => Promise<T>,
    _options?: TransactionRecorderCallOptions,
    enforcedStreamKey: StreamKey | null = null,
    pessimisticHeldToken: { readonly streamKey: StreamKey; active: boolean } | null = null,
  ): Promise<T> {
    const outerHeld = this.heldPessimisticStreams.getStore();
    const attemptHeld = new Set<StreamKey>(outerHeld);
    if (pessimisticHeldToken?.active) {
      attemptHeld.add(pessimisticHeldToken.streamKey);
    }

    return this.heldPessimisticStreams.run(attemptHeld, async () => {
      const readGateway = this.readGateway;
      const readSet = new Map<string, ReadSetEntry>();
      const streamReadVersions = new Map<StreamKey, string>();
      const writeBuffer = new Map<string, BufferedWrite>();
      let targetStreamKey: StreamKey | null = null;
      let heldStreamKey: StreamKey | null = pessimisticHeldToken?.active
        ? pessimisticHeldToken.streamKey
        : null;
      let heldLockPromise: Promise<void> | null = null;
      let releaseHeldLock = null as (() => void) | null;
      let active = true;
      let finished = false;

      const check = () => {
        if (!active) throw new Error('transaction_closed');
      };

      const recordStreamReadVersion = (collection: string) => {
        const streamKey = resolveRecordStreamKey(recordScope, collection);
        if (!streamReadVersions.has(streamKey)) {
          streamReadVersions.set(streamKey, this.readGateway.getStreamWriteVersion(streamKey));
        }
      };

      const recordRead = (collection: string, id: string, revision: number | null) => {
        const key = bufferKey(collection, id);
        if (readSet.has(key)) return;
        readSet.set(key, {
          streamKey: resolveRecordStreamKey(recordScope, collection),
          collection,
          id,
          revision,
        });
      };

      const enforceSingleWriteStream = (streamKey: StreamKey) => {
        if (heldStreamKey !== null && heldStreamKey !== streamKey) {
          throw new ApplicationError('invalid_request', 'cross_stream_write_unsupported');
        }
        if (targetStreamKey !== null && targetStreamKey !== streamKey) {
          throw new ApplicationError('invalid_request', 'cross_stream_write_unsupported');
        }
        if (enforcedStreamKey !== null && streamKey !== enforcedStreamKey) {
          throw new ApplicationError(
            'invalid_request',
            `transaction_stream_mismatch: expected ${enforcedStreamKey}, got ${streamKey}`,
          );
        }
        if (targetStreamKey === null) {
          targetStreamKey = streamKey;
        }
      };

      const ensurePessimisticLock = async (streamKey: StreamKey) => {
        // Synchronously reserve heldStreamKey so parallel getForUpdate calls share one acquisition
        // on the same stream (zero deadlock) or synchronously reject cross-stream access (zero overwrite).
        if (heldStreamKey === streamKey) {
          if (heldLockPromise !== null) {
            await heldLockPromise;
          }
          return;
        }
        if (heldStreamKey !== null && heldStreamKey !== streamKey) {
          throw new ApplicationError('invalid_request', 'cross_stream_write_unsupported');
        }
        if (targetStreamKey !== null && targetStreamKey !== streamKey) {
          throw new ApplicationError('invalid_request', 'cross_stream_write_unsupported');
        }
        if (outerHeld?.has(streamKey) || this.locks.isHeld(streamKey)) {
          throw new ApplicationError(
            'internal',
            `nested_stream_lock: reentrant lock acquisition on stream "${streamKey}"`,
          );
        }
        heldStreamKey = streamKey;
        const acquisition = acquireStreamLock(this.locks, streamKey).then(
          (release) => {
            if (finished) {
              release();
              return;
            }
            attemptHeld.add(streamKey);
            releaseHeldLock = () => {
              attemptHeld.delete(streamKey);
              release();
            };
          },
          (error) => {
            if (heldLockPromise === acquisition) {
              heldLockPromise = null;
              heldStreamKey = null;
            }
            throw error;
          },
        );
        heldLockPromise = acquisition;
        await acquisition;
      };

      const getBaselineRevision = async (
        collection: string,
        id: string,
      ): Promise<number | null> => {
        const key = bufferKey(collection, id);
        const existingRead = readSet.get(key);
        if (existingRead !== undefined) return existingRead.revision;
        const rev = await this.readGateway.reader.records.getRevision(recordScope, collection, id);
        recordRead(collection, id, rev);
        return rev;
      };

      const tx: RecorderTransaction = {
        async *channelGroupIds(collection, principalId, connectionId) {
          if (collection !== 'channel_checkpoints' && collection !== 'channel_sync')
            throw new ApplicationError('invalid_request', 'Invalid channel group collection');
          // Bound the scan to [principal, connection, "..."] including retired groups. Use the
          // recorder's list so pending writes and read-set validation stay in this transaction.
          const prefix = JSON.stringify([principalId, connectionId, '']).slice(0, -2);
          let cursor = prefix;
          for (;;) {
            const page = await tx.list(collection, { cursor, limit: 100 });
            for (const { id } of page.items) {
              if (!id.startsWith(prefix)) return;
              yield id;
            }
            if (!page.nextCursor) return;
            cursor = page.nextCursor;
          }
        },
        eventInboxTargets: async (query) => {
          check();
          recordStreamReadVersion('event_inbox');
          if (!Number.isInteger(query.limit) || query.limit < 1 || query.limit > 100) {
            throw new Error('invalid_page_size');
          }
          let hasBufferedInbox = false;
          let hasPotentialRemoval = false;
          const cursor = query.cursor ?? '';
          const bufferedDoTargets = new Map<string, EventTarget>();
          for (const entry of writeBuffer.values()) {
            if (entry.kind === 'outbox' || entry.collection !== 'event_inbox') continue;
            hasBufferedInbox = true;
            if (entry.kind === 'delete') {
              hasPotentialRemoval = true;
              continue;
            }
            const parsed = JSON.parse(entry.valueJson) as ParsedInboxEntry;
            if (parsed.tag === 'do' && parsed.target) {
              const key = eventTargetKey(parsed.target);
              if (key > cursor) {
                bufferedDoTargets.set(key, parsed.target);
              }
            } else {
              hasPotentialRemoval = true;
            }
          }
          if (!hasBufferedInbox) {
            return this.readGateway.reader.records.eventInboxTargets(recordScope, query);
          }

          const mergedTargets = new Map<string, EventTarget>(bufferedDoTargets);
          let primaryCursor: string | undefined = query.cursor;
          let primaryExhausted = false;

          while (!primaryExhausted) {
            const page = await this.readGateway.reader.records.eventInboxTargets(recordScope, {
              limit: query.limit,
              ...(primaryCursor !== undefined ? { cursor: primaryCursor } : {}),
            });
            for (const candidate of page.items) {
              if (mergedTargets.has(candidate.key)) continue;
              if (hasPotentialRemoval) {
                const checkPage = await tx.eventInboxPage({
                  target: candidate.target,
                  actionOnly: true,
                  limit: 1,
                });
                if (checkPage.items.length === 0) continue;
              }
              mergedTargets.set(candidate.key, candidate.target);
            }
            if (!page.nextCursor) {
              primaryExhausted = true;
              break;
            }
            primaryCursor = page.nextCursor;
            let countAtOrBefore = 0;
            for (const key of mergedTargets.keys()) {
              if (key <= primaryCursor) countAtOrBefore += 1;
            }
            if (countAtOrBefore >= query.limit + 1) break;
          }

          const sorted = [...mergedTargets.entries()]
            .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
            .map(([key, target]) => ({ key, target }));
          const hasMore = sorted.length > query.limit || !primaryExhausted;
          const items = sorted.slice(0, query.limit);
          const last = items.at(-1);
          return hasMore && last ? { items, nextCursor: last.key } : { items };
        },

        eventInboxPage: async (query) => {
          check();
          recordStreamReadVersion('event_inbox');
          if (!Number.isInteger(query.limit) || query.limit < 1 || query.limit > 100) {
            throw new Error('invalid_page_size');
          }
          const targetKey = eventTargetKey(query.target);
          const cursorTuple: readonly [string, string] = query.cursor
            ? (JSON.parse(query.cursor) as [string, string])
            : ['', ''];

          const overriddenIds = new Set<string>();
          const bufferedPuts: StoredRecord<EventInboxMetadata>[] = [];
          for (const entry of writeBuffer.values()) {
            if (entry.kind === 'outbox' || entry.collection !== 'event_inbox') continue;
            overriddenIds.add(entry.id);
            if (entry.kind === 'delete') continue;
            const parsed = JSON.parse(entry.valueJson) as ParsedInboxEntry;
            if (
              !parsed.target ||
              eventTargetKey(parsed.target) !== targetKey ||
              typeof parsed.enqueuedAt !== 'string' ||
              typeof parsed.eventId !== 'string' ||
              (parsed.tag !== 'do' && parsed.tag !== 'wait')
            ) {
              continue;
            }
            if (query.actionOnly && parsed.tag !== 'do') continue;
            if (query.through && parsed.enqueuedAt > query.through) continue;
            if (compareInboxTuple([parsed.enqueuedAt, entry.id], cursorTuple) <= 0) continue;
            bufferedPuts.push({
              id: entry.id,
              revision: entry.revision,
              value: {
                eventId: parsed.eventId,
                target: query.target,
                ...(parsed.group ? { group: parsed.group } : {}),
                tag: parsed.tag,
                enqueuedAt: parsed.enqueuedAt,
              },
            });
          }

          if (overriddenIds.size === 0) {
            return this.readGateway.reader.records.eventInboxPage(recordScope, query);
          }

          const visiblePrimary: StoredRecord<EventInboxMetadata>[] = [];
          let primaryCursor: string | undefined = query.cursor;
          let primaryExhausted = false;

          while (!primaryExhausted) {
            const page = await this.readGateway.reader.records.eventInboxPage(recordScope, {
              ...query,
              limit: query.limit,
              ...(primaryCursor !== undefined ? { cursor: primaryCursor } : {}),
            });
            for (const item of page.items) {
              if (!overriddenIds.has(item.id)) {
                visiblePrimary.push(item);
              }
            }
            if (!page.nextCursor) {
              primaryExhausted = true;
              break;
            }
            primaryCursor = page.nextCursor;
            const primaryCursorTuple = JSON.parse(primaryCursor) as [string, string];
            let countAtOrBefore = visiblePrimary.length;
            for (const put of bufferedPuts) {
              if (compareInboxTuple([put.value.enqueuedAt, put.id], primaryCursorTuple) <= 0) {
                countAtOrBefore += 1;
              }
            }
            if (countAtOrBefore >= query.limit + 1) break;
          }

          const merged = [...visiblePrimary, ...bufferedPuts].sort((a, b) =>
            compareInboxTuple([a.value.enqueuedAt, a.id], [b.value.enqueuedAt, b.id]),
          );
          const hasMore = merged.length > query.limit || !primaryExhausted;
          const items = merged.slice(0, query.limit);
          const last = items.at(-1);
          return hasMore && last
            ? { items, nextCursor: JSON.stringify([last.value.enqueuedAt, last.id]) }
            : { items };
        },

        eventDeliveryPage: async (query) => {
          check();
          recordStreamReadVersion('event_delivery_queue');
          if (!Number.isInteger(query.limit) || query.limit < 1 || query.limit > 10) {
            throw new Error('invalid_page_size');
          }
          const cursor = query.cursor ?? '';
          const wantedTargetKey = query.target ? eventTargetKey(query.target) : undefined;

          const overriddenIds = new Set<string>();
          const bufferedPuts: EventDeliveryMetadata[] = [];
          for (const entry of writeBuffer.values()) {
            if (entry.kind === 'outbox' || entry.collection !== 'event_delivery_queue') continue;
            overriddenIds.add(entry.id);
            if (entry.kind === 'delete' || entry.id <= cursor) continue;
            const parsed = JSON.parse(entry.valueJson) as ParsedDeliveryEntry;
            const target = parsed.delivery?.target;
            const state = parsed.state;
            if (!target || (state !== 'queued' && state !== 'pending')) continue;
            if (query.state && state !== query.state) continue;
            if (wantedTargetKey && eventTargetKey(target) !== wantedTargetKey) continue;
            if (
              query.eventId &&
              (!Array.isArray(parsed.eventIds) || !parsed.eventIds.includes(query.eventId))
            ) {
              continue;
            }
            bufferedPuts.push({
              id: entry.id,
              target: { type: target.type, id: target.id },
              state,
            });
          }

          if (overriddenIds.size === 0) {
            return this.readGateway.reader.records.eventDeliveryPage(recordScope, query);
          }

          bufferedPuts.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

          const visiblePrimary: EventDeliveryMetadata[] = [];
          let primaryCursor: string | undefined = query.cursor;
          let primaryExhausted = false;

          while (!primaryExhausted) {
            const page = await this.readGateway.reader.records.eventDeliveryPage(recordScope, {
              ...query,
              limit: query.limit,
              ...(primaryCursor !== undefined ? { cursor: primaryCursor } : {}),
            });
            for (const item of page.items) {
              if (!overriddenIds.has(item.id)) {
                visiblePrimary.push(item);
              }
            }
            if (!page.nextCursor) {
              primaryExhausted = true;
              break;
            }
            primaryCursor = page.nextCursor;
            let countAtOrBefore = visiblePrimary.length;
            for (const put of bufferedPuts) {
              if (put.id <= primaryCursor) {
                countAtOrBefore += 1;
              } else {
                break;
              }
            }
            if (countAtOrBefore >= query.limit + 1) break;
          }

          const merged = [...visiblePrimary, ...bufferedPuts].sort((a, b) =>
            a.id < b.id ? -1 : a.id > b.id ? 1 : 0,
          );
          const hasMore = merged.length > query.limit || !primaryExhausted;
          const items = merged.slice(0, query.limit);
          const last = items.at(-1);
          return hasMore && last ? { items, nextCursor: last.id } : { items };
        },

        eventOutstanding: async (eventId) => {
          check();
          recordStreamReadVersion('event_delivery_queue');
          recordStreamReadVersion('event_inbox');
          let hasBufferedDelivery = false;
          let hasBufferedInbox = false;
          let bufferedDeliveryQueued = false;
          let bufferedInboxMatched = false;
          const overriddenInboxIds = new Set<string>();

          for (const entry of writeBuffer.values()) {
            if (entry.kind === 'outbox') continue;
            if (entry.collection === 'event_delivery_queue') {
              hasBufferedDelivery = true;
              if (entry.kind === 'put') {
                const parsed = JSON.parse(entry.valueJson) as ParsedDeliveryEntry;
                if (Array.isArray(parsed.eventIds) && parsed.eventIds.includes(eventId)) {
                  if (parsed.state === 'pending') return 'pending';
                  if (parsed.state === 'queued') bufferedDeliveryQueued = true;
                }
              }
            } else if (entry.collection === 'event_inbox') {
              hasBufferedInbox = true;
              overriddenInboxIds.add(entry.id);
              if (entry.kind === 'put') {
                const parsed = JSON.parse(entry.valueJson) as ParsedInboxEntry;
                if (parsed.eventId === eventId) {
                  bufferedInboxMatched = true;
                }
              }
            }
          }

          if (!hasBufferedDelivery && !hasBufferedInbox) {
            return this.readGateway.reader.records.eventOutstanding(recordScope, eventId);
          }

          const pendingDeliveries = await tx.eventDeliveryPage({
            limit: 1,
            eventId,
            state: 'pending',
          });
          if (pendingDeliveries.items.length > 0) return 'pending';

          if (bufferedDeliveryQueued) return 'queued';

          const queuedDeliveries = await tx.eventDeliveryPage({
            limit: 1,
            eventId,
            state: 'queued',
          });
          if (queuedDeliveries.items.length > 0) return 'queued';

          if (bufferedInboxMatched) return 'queued';

          let inboxCursor: string | undefined;
          while (true) {
            const page = await this.readGateway.reader.records.list<ParsedInboxEntry>(
              recordScope,
              'event_inbox',
              { limit: 200, ...(inboxCursor !== undefined ? { cursor: inboxCursor } : {}) },
            );
            for (const item of page.items) {
              if (!overriddenInboxIds.has(item.id) && item.value?.eventId === eventId) {
                return 'queued';
              }
            }
            if (!page.nextCursor) break;
            inboxCursor = page.nextCursor;
          }

          return null;
        },
        async *diagnosticRows<R>(
          collection: Parameters<StorageTransaction['diagnosticRows']>[0],
          range: Parameters<StorageTransaction['diagnosticRows']>[1],
        ) {
          check();
          recordStreamReadVersion(collection);
          for await (const row of readGateway.reader.records.diagnosticRows<R>(
            recordScope,
            collection,
            range,
          )) {
            check();
            yield row;
          }
        },
        outputReservations: (principal, since, except) => {
          check();
          recordStreamReadVersion('output-requests');
          return this.readGateway.reader.records.outputReservations(
            recordScope,
            principal,
            since,
            except,
          );
        },
        outputIds: (principal, query) => {
          check();
          recordStreamReadVersion('output-requests');
          return this.readGateway.reader.records.outputIds(recordScope, principal, query);
        },
        activeFollowups: <R>(principal: string, conversationId: string) => {
          check();
          recordStreamReadVersion('output-requests');
          return this.readGateway.reader.records.activeFollowups<R>(
            recordScope,
            principal,
            conversationId,
          );
        },
        followupStatus: (principal, ids, pluginId, ideaId, legacy) => {
          check();
          recordStreamReadVersion('output-requests');
          return this.readGateway.reader.records.followupStatus(
            recordScope,
            principal,
            ids,
            pluginId,
            ideaId,
            legacy,
          );
        },
        conversationRows: async <R>(
          query: Parameters<StorageTransaction['conversationRows']>[0],
        ) => {
          check();
          const collection = CONVERSATION_ROW_COLLECTIONS[query.kind];
          if (!collection) {
            throw new ApplicationError('invalid_request', 'Unknown conversation query');
          }
          const rawLimit = 'limit' in query ? query.limit : undefined;
          if (rawLimit !== undefined && (!Number.isSafeInteger(rawLimit) || rawLimit < 0)) {
            throw new ApplicationError('invalid_request', 'Invalid conversation row limit');
          }

          recordStreamReadVersion(collection);
          if (query.kind === 'deliveries' && query.conversationId !== undefined) {
            recordStreamReadVersion('conversation-messages');
          } else if (query.kind === 'runs' && Boolean(query.includeRunIds)) {
            recordStreamReadVersion('conversation-work');
          }

          const relevantBuffered: BufferedWrite[] = [];
          let hasBufferedMessages = false;
          let hasBufferedWork = false;
          for (const entry of writeBuffer.values()) {
            if (entry.kind === 'outbox') continue;
            if (entry.collection === collection) {
              relevantBuffered.push(entry);
            }
            if (entry.collection === 'conversation-messages') hasBufferedMessages = true;
            if (entry.collection === 'conversation-work') hasBufferedWork = true;
          }

          const needsOverlay =
            relevantBuffered.length > 0 ||
            (query.kind === 'deliveries' &&
              query.conversationId !== undefined &&
              hasBufferedMessages) ||
            (query.kind === 'runs' && Boolean(query.includeRunIds) && hasBufferedWork);

          if (!needsOverlay) {
            return this.readGateway.reader.records.conversationRows<R>(recordScope, query);
          }

          const overriddenIds = new Set<string>(relevantBuffered.map((entry) => entry.id));

          // Auxiliary sets needed for cross-collection buffered predicates and join re-filtering.
          let deliveryConversationMessageIds: Set<string> | undefined;
          if (query.kind === 'deliveries' && query.conversationId !== undefined) {
            const convMessages = await tx.conversationRows<{ messageId?: string }>({
              kind: 'messages',
              conversationId: query.conversationId,
            });
            deliveryConversationMessageIds = new Set(
              convMessages
                .map((row) => row.value?.messageId)
                .filter((mid): mid is string => typeof mid === 'string'),
            );
          }

          let associatedWorkRunIds: Set<string> | undefined;
          if (query.kind === 'runs' && query.includeRunIds) {
            const allWork = await tx.conversationRows<{ view?: { runId?: string } }>({
              kind: 'work',
              ...(query.conversationId !== undefined
                ? { conversationId: query.conversationId }
                : {}),
            });
            associatedWorkRunIds = new Set(
              allWork
                .map((row) => row.value?.view?.runId)
                .filter((rid): rid is string => typeof rid === 'string'),
            );
          }

          const refilterPrimaryJoin =
            (query.kind === 'deliveries' &&
              query.conversationId !== undefined &&
              hasBufferedMessages) ||
            (query.kind === 'runs' && Boolean(query.includeRunIds) && hasBufferedWork);

          const needsFullWorkOrderOverlay =
            query.kind === 'work' &&
            relevantBuffered.length > 0 &&
            (query.historyExceptionsAfter !== undefined ||
              query.windowMessageIds !== undefined ||
              // An earlier turn can become unresolved without changing its insertion order.
              (query.unresolvedOutcome &&
                relevantBuffered.some(
                  (entry) => entry.kind === 'put' && entry.initialBaselineRevision !== null,
                )));

          if (needsFullWorkOrderOverlay) {
            const allPrimaryWork = await this.readGateway.reader.records.conversationRows<R>(
              recordScope,
              {
                kind: 'work',
                ...(query.conversationId !== undefined
                  ? { conversationId: query.conversationId }
                  : {}),
              },
            );
            const bufferedInPlacePutById = new Map<string, StoredRecord<R>>();
            const bufferedPutsOrdered: StoredRecord<R>[] = [];
            for (const entry of relevantBuffered) {
              if (entry.kind !== 'put') continue;
              const rec: StoredRecord<R> = {
                id: entry.id,
                revision: entry.revision,
                value: JSON.parse(entry.valueJson) as R,
              };
              if (!entry.hadDelete) {
                bufferedInPlacePutById.set(entry.id, rec);
              }
              bufferedPutsOrdered.push(rec);
            }

            const placed = new Set<string>();
            const combinedWork: StoredRecord<R>[] = [];
            for (const row of allPrimaryWork) {
              if (overriddenIds.has(row.id)) {
                const replacement = bufferedInPlacePutById.get(row.id);
                if (replacement) {
                  combinedWork.push(replacement);
                  placed.add(row.id);
                }
                continue;
              }
              combinedWork.push(row);
            }
            for (const rec of bufferedPutsOrdered) {
              if (!placed.has(rec.id)) {
                combinedWork.push(rec);
              }
            }

            const historyAnchorIndex =
              query.historyExceptionsAfter !== undefined
                ? combinedWork.findIndex((row) => row.id === query.historyExceptionsAfter)
                : -1;
            const latestWorkIdByConversation = new Map<string, string>();
            if (query.windowMessageIds !== undefined) {
              for (const row of combinedWork) {
                const convId = asRecordObject(asRecordObject(row.value)?.['view'])?.[
                  'conversationId'
                ];
                if (typeof convId === 'string') {
                  latestWorkIdByConversation.set(convId, row.id);
                }
              }
            }

            let filteredWork = combinedWork.filter((row, index) => {
              const convId = asRecordObject(asRecordObject(row.value)?.['view'])?.[
                'conversationId'
              ];
              const isLatestWorkInConversation =
                typeof convId === 'string' && latestWorkIdByConversation.get(convId) === row.id;
              const isAfterHistoryExceptionsId =
                historyAnchorIndex !== -1 && index > historyAnchorIndex;
              return matchesConversationRowPredicate(query, row.id, row.value, {
                isLatestWorkInConversation,
                isAfterHistoryExceptionsId,
              });
            });

            if (rawLimit !== undefined) {
              if (rawLimit === 0) return [];
              filteredWork =
                query.latest === true
                  ? filteredWork.slice(-rawLimit)
                  : filteredWork.slice(0, rawLimit);
            }
            return filteredWork;
          }

          // Fetch primary rows without premature truncation or stale committed join filters so
          // buffered puts/deletes produce exact top-N, runner-up latestHumanAt, and joined results.
          let primaryQuery: ConversationRowQuery = query;
          if (query.kind === 'messages' && query.latestHumanAt) {
            const { latestHumanAt: _droppedLatestHumanAt, limit: _droppedLimit, ...rest } = query;
            primaryQuery = { ...rest, human: true };
          } else if (
            query.kind === 'deliveries' &&
            query.conversationId !== undefined &&
            hasBufferedMessages
          ) {
            const { conversationId: _droppedConversationId, ...rest } = query;
            primaryQuery = rest;
          } else if (query.kind === 'runs' && Boolean(query.includeRunIds) && hasBufferedWork) {
            const { includeRunIds: _droppedIncludeRunIds, ...rest } = query;
            primaryQuery = rest;
          } else if ('limit' in query && query.limit !== undefined) {
            if (query.kind === 'changes') {
              primaryQuery = { ...query, limit: query.limit + overriddenIds.size };
            } else {
              const { limit: _droppedLimit, ...withoutLimit } = query;
              primaryQuery = withoutLimit as ConversationRowQuery;
            }
          }
          const primaryRows = await this.readGateway.reader.records.conversationRows<R>(
            recordScope,
            primaryQuery,
          );

          const bufferedPuts = relevantBuffered.filter(
            (entry): entry is Extract<BufferedWrite, { kind: 'put' }> => entry.kind === 'put',
          );
          const lastBufferedWorkId =
            query.kind === 'work' && query.windowMessageIds
              ? bufferedPuts
                  .filter((entry) => {
                    if (query.conversationId === undefined) return true;
                    const parsed = asRecordObject(JSON.parse(entry.valueJson));
                    return (
                      asRecordObject(parsed?.['view'])?.['conversationId'] === query.conversationId
                    );
                  })
                  .at(-1)?.id
              : undefined;
          const historyAnchorBufferedIndex =
            query.kind === 'work' && query.historyExceptionsAfter !== undefined
              ? bufferedPuts.findIndex((entry) => entry.id === query.historyExceptionsAfter)
              : -1;

          const bufferedMatches: StoredRecord<R>[] = [];
          const bufferedMatchById = new Map<string, StoredRecord<R>>();
          for (let i = 0; i < bufferedPuts.length; i++) {
            const entry = bufferedPuts[i]!;
            const parsed = JSON.parse(entry.valueJson) as R;
            const isAfterHistoryExceptionsId =
              historyAnchorBufferedIndex === -1 ? true : i > historyAnchorBufferedIndex;
            const isLatestWorkInConversation =
              lastBufferedWorkId !== undefined && entry.id === lastBufferedWorkId;
            if (
              matchesConversationRowPredicate(query, entry.id, parsed, {
                ...(deliveryConversationMessageIds ? { deliveryConversationMessageIds } : {}),
                ...(associatedWorkRunIds ? { associatedWorkRunIds } : {}),
                isLatestWorkInConversation,
                isAfterHistoryExceptionsId,
              })
            ) {
              const match: StoredRecord<R> = {
                id: entry.id,
                revision: entry.revision,
                value: parsed,
              };
              bufferedMatches.push(match);
              if (!entry.hadDelete) {
                bufferedMatchById.set(entry.id, match);
              }
            }
          }

          // Preserve original array position when updating existing rows in place, while applying
          // merged cross-collection join predicates to non-overridden primary rows.
          const placedBufferedIds = new Set<string>();
          let merged: StoredRecord<R>[] = [];
          for (const row of primaryRows) {
            if (overriddenIds.has(row.id)) {
              const replacement = bufferedMatchById.get(row.id);
              if (replacement) {
                merged.push(replacement);
                placedBufferedIds.add(row.id);
              }
              continue;
            }
            if (
              refilterPrimaryJoin &&
              !matchesConversationRowPredicate(query, row.id, row.value, {
                ...(deliveryConversationMessageIds ? { deliveryConversationMessageIds } : {}),
                ...(associatedWorkRunIds ? { associatedWorkRunIds } : {}),
              })
            ) {
              continue;
            }
            merged.push(row);
          }
          for (const match of bufferedMatches) {
            if (!placedBufferedIds.has(match.id)) {
              merged.push(match);
            }
          }

          if (query.kind === 'views' && query.recentSidechats) {
            merged.sort((a, b) => {
              const ca = asRecordObject(a.value)?.['createdAt'];
              const cb = asRecordObject(b.value)?.['createdAt'];
              const sa = typeof ca === 'string' ? ca : null;
              const sb = typeof cb === 'string' ? cb : null;
              if (sa !== sb) {
                if (sa === null) return 1;
                if (sb === null) return -1;
                return sa > sb ? -1 : 1;
              }
              return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
            });
          } else if (query.kind === 'messages' && query.latestHumanAt) {
            merged.sort((a, b) => {
              const ta = String(asRecordObject(a.value)?.['createdAt'] ?? '');
              const tb = String(asRecordObject(b.value)?.['createdAt'] ?? '');
              return ta < tb ? -1 : ta > tb ? 1 : 0;
            });
          } else if (query.kind === 'messages' && query.conversationId !== undefined) {
            merged.sort((a, b) => {
              const sa = Number(asRecordObject(a.value)?.['seq'] ?? 0);
              const sb = Number(asRecordObject(b.value)?.['seq'] ?? 0);
              return sa - sb;
            });
          } else if (query.kind === 'work' && query.schedule) {
            merged.sort((a, b) => {
              const key = (r: typeof a) => String(asRecordObject(r.value)?.['clientMessageId']);
              return key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0;
            });
          } else if (query.kind === 'changes') {
            merged.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
          }

          const isLatest =
            ('latest' in query && query.latest === true) ||
            (query.kind === 'messages' && query.latestHumanAt === true);
          const effectiveLimit = query.kind === 'messages' && query.latestHumanAt ? 1 : rawLimit;

          if (effectiveLimit !== undefined) {
            if (effectiveLimit === 0) return [];
            merged = isLatest ? merged.slice(-effectiveLimit) : merged.slice(0, effectiveLimit);
          }

          return merged;
        },
        lastConversationMessageSeq: async (conversationId) => {
          check();
          recordStreamReadVersion('conversation-messages');
          let hasBufferedMessages = false;
          let hasMutatingOrDeletedMessage = false;
          let maxBufferedSeq = 0;
          for (const entry of writeBuffer.values()) {
            if (entry.kind === 'outbox' || entry.collection !== 'conversation-messages') continue;
            hasBufferedMessages = true;
            if (entry.kind === 'delete' || entry.initialBaselineRevision !== null) {
              hasMutatingOrDeletedMessage = true;
              continue;
            }
            const parsed = asRecordObject(JSON.parse(entry.valueJson));
            if (parsed?.['conversationId'] === conversationId) {
              const seqVal = Number(parsed['seq'] ?? 0);
              if (seqVal > maxBufferedSeq) maxBufferedSeq = seqVal;
            }
          }
          if (!hasBufferedMessages) {
            return this.readGateway.reader.records.lastConversationMessageSeq(
              recordScope,
              conversationId,
            );
          }
          if (hasMutatingOrDeletedMessage) {
            const latest = await tx.conversationRows<{ seq?: number }>({
              kind: 'messages',
              conversationId,
              latest: true,
              limit: 1,
            });
            return Number(latest[0]?.value?.seq ?? 0);
          }
          const primaryMax = await this.readGateway.reader.records.lastConversationMessageSeq(
            recordScope,
            conversationId,
          );
          return Math.max(primaryMax, maxBufferedSeq);
        },
        getConversationRuns: async (ids) => {
          check();
          if (ids.length === 0) return [];

          const missingIds: string[] = [];
          const missingSeen = new Set<string>();
          for (const id of ids) {
            if (
              !writeBuffer.has(bufferKey('conversation-run-details', id)) &&
              !missingSeen.has(id)
            ) {
              missingSeen.add(id);
              missingIds.push(id);
            }
          }
          const primaryRecords =
            missingIds.length > 0
              ? await this.readGateway.reader.records.getConversationRuns(recordScope, missingIds)
              : [];
          const primaryById = new Map(primaryRecords.map((rec) => [rec.id, rec]));
          for (const id of missingIds) {
            const rec = primaryById.get(id);
            recordRead('conversation-run-details', id, rec ? rec.revision : null);
          }

          const result: Awaited<ReturnType<StorageTransaction['getConversationRuns']>> = [];
          for (const id of ids) {
            const buffered = writeBuffer.get(bufferKey('conversation-run-details', id));
            if (buffered) {
              if (buffered.kind === 'delete' || buffered.kind === 'outbox') continue;
              const parsed = asRecordObject(JSON.parse(buffered.valueJson));
              const run = parsed?.['run'] as
                | Awaited<ReturnType<StorageTransaction['getConversationRuns']>>[number]['value']
                | undefined;
              if (run !== undefined) {
                result.push({ id, revision: buffered.revision, value: run });
              }
            } else {
              const rec = primaryById.get(id);
              if (rec) result.push(rec);
            }
          }
          return result;
        },
        searchEvents: (query) => {
          check();
          recordStreamReadVersion('events');
          return this.readGateway.reader.records.searchEvents(recordScope, query);
        },
        listScheduleTiming: (query) => {
          check();
          recordStreamReadVersion('schedules');
          return this.readGateway.reader.records.listScheduleTiming(recordScope, query);
        },
        listSchedules: <R>(query: Parameters<StorageTransaction['listSchedules']>[0]) => {
          check();
          recordStreamReadVersion('schedules');
          return this.readGateway.reader.records.listSchedules<R>(recordScope, query);
        },

        ...(this.readGateway.reader.records.wikiPage
          ? {
              wikiPage: (
                query: NonNullable<Parameters<NonNullable<StorageTransaction['wikiPage']>>[0]>,
              ) => {
                check();
                recordStreamReadVersion('wiki-pages');
                return this.readGateway.reader.records.wikiPage!(recordScope, query);
              },
            }
          : {}),

        canReuse: async (collection, id, revision) => {
          check();
          const buffered = writeBuffer.get(bufferKey(collection, id));
          if (buffered) {
            return buffered.kind !== 'delete' && buffered.revision === revision;
          }
          const reusable = await this.readGateway.canReuseRecord(
            recordScope,
            collection,
            id,
            revision,
          );
          if (reusable) {
            recordRead(collection, id, revision);
          }
          return reusable;
        },

        get: async <R>(collection: string, id: string): Promise<StoredRecord<R> | null> => {
          check();
          const buffered = writeBuffer.get(bufferKey(collection, id));
          if (buffered) {
            if (buffered.kind === 'delete') return null;
            return {
              id,
              revision: buffered.revision,
              value: JSON.parse(buffered.valueJson) as R,
            };
          }
          const record = await this.readGateway.getRecord<R>(recordScope, collection, id);
          recordRead(collection, id, record ? record.revision : null);
          return record;
        },

        getForUpdate: async <R>(
          collection: string,
          id: string,
        ): Promise<StoredRecord<R> | null> => {
          check();
          const streamKey = resolveRecordStreamKey(recordScope, collection);
          await ensurePessimisticLock(streamKey);
          check();
          const buffered = writeBuffer.get(bufferKey(collection, id));
          if (buffered) {
            if (buffered.kind === 'delete') return null;
            return {
              id,
              revision: buffered.revision,
              value: JSON.parse(buffered.valueJson) as R,
            };
          }
          const record = await this.readGateway.getRecord<R>(recordScope, collection, id);
          recordRead(collection, id, record ? record.revision : null);
          return record;
        },

        getItem: async <V, R>(
          collection: string,
          id: string,
          selector: (value: V, key: string) => R,
          itemKey: string,
        ): Promise<StoredRecord<R> | null> => {
          check();
          const buffered = writeBuffer.get(bufferKey(collection, id));
          if (buffered) {
            if (buffered.kind === 'delete') return null;
            const projected = selector(JSON.parse(buffered.valueJson) as V, itemKey);
            const json = JSON.stringify(projected);
            if (json === undefined) {
              throw new TypeError('getItem selector must return JSON data');
            }
            return {
              id,
              revision: buffered.revision,
              value: JSON.parse(json) as R,
            };
          }
          const record = await this.readGateway.getRecordItem<V, R>(
            recordScope,
            collection,
            id,
            selector,
            itemKey,
          );
          if (record && record.value === undefined) {
            throw new TypeError('getItem selector must return JSON data');
          }
          recordRead(collection, id, record ? record.revision : null);
          return record;
        },

        getMany: async <R>(
          collection: string,
          ids: readonly string[],
        ): Promise<StoredRecord<R>[]> => {
          check();
          if (ids.length === 0) return [];
          const unbufferedIds: string[] = [];
          const unbufferedSeen = new Set<string>();
          for (const id of ids) {
            if (!writeBuffer.has(bufferKey(collection, id)) && !unbufferedSeen.has(id)) {
              unbufferedSeen.add(id);
              unbufferedIds.push(id);
            }
          }
          const fetchedById = new Map<string, StoredRecord<R>>();
          if (unbufferedIds.length > 0) {
            const fetched = await this.readGateway.getManyRecords<R>(
              recordScope,
              collection,
              unbufferedIds,
            );
            for (const rec of fetched) {
              fetchedById.set(rec.id, rec);
            }
            for (const id of unbufferedIds) {
              const rec = fetchedById.get(id);
              recordRead(collection, id, rec ? rec.revision : null);
            }
          }
          const result: StoredRecord<R>[] = [];
          for (const id of ids) {
            const buffered = writeBuffer.get(bufferKey(collection, id));
            if (buffered) {
              if (buffered.kind !== 'delete') {
                result.push({
                  id,
                  revision: buffered.revision,
                  value: JSON.parse(buffered.valueJson) as R,
                });
              }
            } else {
              const rec = fetchedById.get(id);
              if (rec) {
                result.push({
                  id: rec.id,
                  revision: rec.revision,
                  value: JSON.parse(JSON.stringify(rec.value)) as R,
                });
              }
            }
          }
          return result;
        },

        list: async <R>(collection: string, query: PageQuery): Promise<Page<StoredRecord<R>>> => {
          check();
          recordStreamReadVersion(collection);
          if (!Number.isInteger(query.limit) || query.limit < 1 || query.limit > 200) {
            throw new Error('invalid_page_size');
          }
          const cursor = query.cursor ?? '';
          const overriddenIds = new Set<string>();
          const bufferedPuts: StoredRecord<R>[] = [];
          for (const entry of writeBuffer.values()) {
            const entryCollection = entry.kind === 'outbox' ? 'outbox' : entry.collection;
            if (entryCollection !== collection) continue;
            overriddenIds.add(entry.id);
            if (entry.kind !== 'delete' && entry.id > cursor) {
              bufferedPuts.push({
                id: entry.id,
                revision: entry.revision,
                value: JSON.parse(entry.valueJson) as R,
              });
            }
          }

          if (overriddenIds.size === 0) {
            const page = await this.readGateway.reader.records.list<R>(
              recordScope,
              collection,
              query,
            );
            for (const item of page.items) {
              recordRead(collection, item.id, item.revision);
            }
            return page;
          }

          bufferedPuts.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

          const visiblePrimary: StoredRecord<R>[] = [];
          let primaryCursor: string | undefined = query.cursor;
          let primaryExhausted = false;

          while (!primaryExhausted) {
            const page = await this.readGateway.reader.records.list<R>(recordScope, collection, {
              limit: query.limit,
              ...(primaryCursor !== undefined ? { cursor: primaryCursor } : {}),
            });
            for (const item of page.items) {
              if (!overriddenIds.has(item.id)) {
                visiblePrimary.push(item);
              }
            }
            if (!page.nextCursor) {
              primaryExhausted = true;
              break;
            }
            primaryCursor = page.nextCursor;
            let countAtOrBefore = visiblePrimary.length;
            for (const put of bufferedPuts) {
              if (put.id <= primaryCursor) {
                countAtOrBefore += 1;
              } else {
                break;
              }
            }
            if (countAtOrBefore >= query.limit + 1) break;
          }

          const merged = [...visiblePrimary, ...bufferedPuts].sort((a, b) =>
            a.id < b.id ? -1 : a.id > b.id ? 1 : 0,
          );
          const hasMore = merged.length > query.limit || !primaryExhausted;
          const items = merged.slice(0, query.limit);

          for (const item of items) {
            if (!overriddenIds.has(item.id)) {
              recordRead(collection, item.id, item.revision);
            }
          }

          const last = items.at(-1);
          return hasMore && last ? { items, nextCursor: last.id } : { items };
        },

        put: async <V>(
          collection: string,
          input: { id: string; expectedRevision: number | null; value: V },
        ): Promise<StoredRecord<V>> => {
          check();
          if (collection === 'progress-meta' || collection === 'progress-artifacts') {
            throw new ApplicationError('forbidden', 'progress_meta_reserved');
          }
          const streamKey = resolveRecordStreamKey(recordScope, collection);
          const streamDomain = resolveRecordStreamDomain(recordScope.agentId, collection);
          enforceSingleWriteStream(streamKey);

          const key = bufferKey(collection, input.id);
          const existingBuffered = writeBuffer.get(key);
          let previous: number | null;
          let hadDelete = false;
          let initialBaselineRevision: number | null;

          if (existingBuffered) {
            if (existingBuffered.kind === 'delete') {
              previous = null;
              hadDelete = true;
              initialBaselineRevision = readSet.get(key)?.revision ?? null;
            } else {
              previous = existingBuffered.revision;
              hadDelete = existingBuffered.hadDelete;
              initialBaselineRevision =
                existingBuffered.kind === 'put'
                  ? existingBuffered.initialBaselineRevision
                  : (readSet.get(key)?.revision ?? null);
            }
          } else {
            previous = await getBaselineRevision(collection, input.id);
            initialBaselineRevision = previous;
          }

          if (previous !== input.expectedRevision) {
            throw new ApplicationError('conflict', 'revision_conflict');
          }

          const revision = (previous ?? 0) + 1;
          const valueJson = JSON.stringify(input.value);
          if (valueJson === undefined) {
            throw new TypeError('Record value must be JSON serializable');
          }

          writeBuffer.set(key, {
            kind: 'put',
            streamKey,
            streamDomain,
            collection,
            id: input.id,
            revision,
            hadDelete,
            initialBaselineRevision,
            valueJson,
          });

          return {
            id: input.id,
            revision,
            value: JSON.parse(valueJson) as V,
          };
        },

        delete: async (collection: string, id: string): Promise<void> => {
          check();
          if (collection === 'progress-meta' || collection === 'progress-artifacts') {
            throw new ApplicationError('forbidden', 'progress_meta_reserved');
          }
          const streamKey = resolveRecordStreamKey(recordScope, collection);
          const streamDomain = resolveRecordStreamDomain(recordScope.agentId, collection);
          enforceSingleWriteStream(streamKey);

          writeBuffer.set(bufferKey(collection, id), {
            kind: 'delete',
            streamKey,
            streamDomain,
            collection,
            id,
          });
        },

        appendOutbox: async (input: {
          id: string;
          destination: string;
          payload: JsonValue;
        }): Promise<void> => {
          check();
          const streamKey = resolveRecordStreamKey(recordScope, 'outbox');
          const streamDomain = resolveRecordStreamDomain(recordScope.agentId, 'outbox');
          enforceSingleWriteStream(streamKey);

          const key = bufferKey('outbox', input.id);
          const existingBuffered = writeBuffer.get(key);
          let previous: number | null;
          let hadDelete = false;
          if (existingBuffered) {
            previous = existingBuffered.kind === 'delete' ? null : existingBuffered.revision;
            hadDelete = existingBuffered.kind === 'delete';
          } else {
            previous = await getBaselineRevision('outbox', input.id);
          }
          if (previous !== null) {
            throw new ApplicationError('conflict', 'revision_conflict');
          }

          const valueJson = JSON.stringify({
            destination: input.destination,
            payload: input.payload,
          });
          writeBuffer.set(key, {
            kind: 'outbox',
            streamKey,
            streamDomain,
            id: input.id,
            destination: input.destination,
            payload: JSON.parse(JSON.stringify(input.payload)) as JsonValue,
            revision: 1,
            hadDelete,
            valueJson,
          });
        },
      };

      try {
        const result = await operation(tx);
        active = false;

        if (writeBuffer.size === 0) {
          return result;
        }

        const commitStreamKey = targetStreamKey!;
        // Final fail-closed check across every buffered mutation.
        for (const entry of writeBuffer.values()) {
          if (entry.streamKey !== commitStreamKey) {
            throw new ApplicationError('invalid_request', 'cross_stream_write_unsupported');
          }
        }

        const commitUnderLock = async (): Promise<void> => {
          // Verify range/aggregate stream-level reads on the target write stream have not been invalidated.
          const expectedStreamVersion = streamReadVersions.get(commitStreamKey);
          if (
            expectedStreamVersion !== undefined &&
            this.readGateway.getStreamWriteVersion(commitStreamKey) !== expectedStreamVersion
          ) {
            throw new ApplicationError('conflict', 'revision_conflict');
          }

          // Re-validate every point-read entry in ReadSet (including cross-stream point reads) under StreamLock.
          for (const readEntry of readSet.values()) {
            const currentRevision = await this.readGateway.reader.records.getRevision(
              recordScope,
              readEntry.collection,
              readEntry.id,
            );
            if (currentRevision !== readEntry.revision) {
              throw new ApplicationError('conflict', 'revision_conflict');
            }
          }

          const mutations: LogicalMutation[] = [];
          for (const entry of writeBuffer.values()) {
            if (entry.kind === 'delete') {
              mutations.push({
                op: 'record.delete',
                scope: recordScope,
                streamDomain: entry.streamDomain,
                collection: entry.collection,
                id: entry.id,
              });
            } else if (entry.kind === 'put') {
              if (entry.hadDelete) {
                mutations.push({
                  op: 'record.delete',
                  scope: recordScope,
                  streamDomain: entry.streamDomain,
                  collection: entry.collection,
                  id: entry.id,
                });
              }
              mutations.push({
                op: 'record.put',
                scope: recordScope,
                streamDomain: entry.streamDomain,
                collection: entry.collection,
                id: entry.id,
                revision: entry.revision,
                expectedRevision: entry.hadDelete ? null : entry.initialBaselineRevision,
                value: JSON.parse(entry.valueJson) as JsonValue,
              });
            } else {
              if (entry.hadDelete) {
                mutations.push({
                  op: 'record.delete',
                  scope: recordScope,
                  streamDomain: entry.streamDomain,
                  collection: 'outbox',
                  id: entry.id,
                });
              }
              mutations.push({
                op: 'entity.put',
                entityType: 'outbox',
                scope: recordScope,
                key: entry.id,
                state: {
                  id: entry.id,
                  destination: entry.destination,
                  payload: entry.payload,
                  revision: entry.revision,
                },
              });
            }
          }

          const batch: LogicalMutationBatch = {
            batchId: randomUUID(),
            streamKey: commitStreamKey,
            committedAt: this.now(),
            mutations,
          };
          await this.multiWrite.commit(batch, { lockHeld: true });
        };

        const ownsCommitLock =
          (pessimisticHeldToken !== null &&
            pessimisticHeldToken.active &&
            pessimisticHeldToken.streamKey === commitStreamKey) ||
          (heldStreamKey === commitStreamKey && releaseHeldLock !== null);
        if (ownsCommitLock) {
          await commitUnderLock();
        } else if (outerHeld?.has(commitStreamKey)) {
          throw new ApplicationError(
            'internal',
            `nested_stream_lock: reentrant lock acquisition on stream "${commitStreamKey}"`,
          );
        } else {
          await this.locks.runExclusive(commitStreamKey, commitUnderLock);
        }

        return result;
      } finally {
        active = false;
        finished = true;
        const release = releaseHeldLock;
        releaseHeldLock = null;
        release?.();
      }
    });
  }
}
