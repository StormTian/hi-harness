import type {
  ClaimRecentWindowInput,
  DataScope,
  FinishRecentWindowInput,
  IngestRecentMessagesInput,
  RecentConversationRef,
  RecentMessageChange,
  RecentMessageHit,
  RecentMessageReceipt,
  RecentWindowClaim,
} from '@hi-harness/contracts';

export type IndexedRecentMessageChange =
  | (Extract<RecentMessageChange, { op: 'upsert' }> & { searchText: string })
  | Extract<RecentMessageChange, { op: 'retract' }>;

export interface RecentMemoryStore {
  ingest(
    scope: DataScope,
    input: Omit<IngestRecentMessagesInput, 'messages'> & {
      messages: readonly IndexedRecentMessageChange[];
    },
    now: number,
  ): Promise<RecentMessageReceipt[]>;
  /** Conversations must come from host authorization; an empty list permits no recall. */
  recall(
    scope: DataScope,
    input: {
      conversations: readonly RecentConversationRef[];
      terms: readonly string[];
      from: number;
      to: number;
      limit: number;
    },
    now: number,
  ): Promise<RecentMessageHit[]>;
  /** Leases a bounded snapshot to the trusted extraction worker. */
  claim(
    scope: DataScope,
    input: ClaimRecentWindowInput,
    now: number,
  ): Promise<RecentWindowClaim | null>;
  finish(scope: DataScope, input: FinishRecentWindowInput, now: number): Promise<void>;
  /** Removes a batch of expired bodies, tombstones, and their index entries. */
  prune(now: number, limit: number): Promise<number>;
}
