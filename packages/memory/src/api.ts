import type {
  RequestContext,
  BrowseMemoriesInput,
  MemoryListResult,
  MemoryGraphResult,
  UpsertMemoryInput,
  RecallMemoryInput,
  DeleteMemoryInput,
  MemoryWriteReceipt,
  MemoryRecallResult,
  MemoryDocument,
  MemoryTombstone,
  MemoryDeleteReceipt,
  MemoryServiceStatus,
  MemoryGraphRetryResult,
} from '@hi-harness/contracts';

export type {
  BrowseMemoriesInput,
  MemoryListResult,
  MemoryGraphResult,
  MemoryConflict,
  MemoryConflictResult,
  MemoryFormat,
  RecallMode,
  ChunkingOptions,
  MemorySource,
  UpsertMemoryInput,
  RecallMemoryInput,
  DeleteMemoryInput,
  IndexState,
  IndexChannelStatus,
  MemoryIndexStatus,
  MemoryWriteReceipt,
  MemoryDocument,
  MemoryTombstone,
  MemoryDeleteReceipt,
  RecallChannelStatus,
  MemoryRecallItem,
  MemoryRecallResult,
  CapabilityState,
  MemoryServiceStatus,
  MemoryEvidenceGroup,
} from '@hi-harness/contracts';

export interface MemoryService {
  conflicts(
    context: RequestContext,
    memoryId: string,
  ): Promise<import('@hi-harness/contracts').MemoryConflictResult>;
  list(context: RequestContext, input: BrowseMemoriesInput): Promise<MemoryListResult>;
  graph(
    context: RequestContext,
    input: Omit<BrowseMemoriesInput, 'cursor'>,
  ): Promise<MemoryGraphResult>;
  upsert(
    context: RequestContext,
    input: UpsertMemoryInput & { evidenceConfidence?: number },
  ): Promise<MemoryWriteReceipt>;
  recall(context: RequestContext, input: RecallMemoryInput): Promise<MemoryRecallResult>;
  get(context: RequestContext, memoryId: string): Promise<MemoryDocument | MemoryTombstone | null>;
  remove(context: RequestContext, input: DeleteMemoryInput): Promise<MemoryDeleteReceipt>;
  status(context: RequestContext): Promise<MemoryServiceStatus>;
  setGraphEnabled(
    context: RequestContext,
    input: { enabled: boolean },
  ): Promise<{ enabled: boolean }>;
  retryGraph(context: RequestContext): Promise<MemoryGraphRetryResult>;
  /** Start graph maintenance in the background; at most one run per Agent. */
  maintain(
    context: RequestContext,
  ): Promise<import('@hi-harness/contracts').MemoryMaintenanceStatus>;
  /** Latest maintenance run of this Agent, or idle. */
  maintenance(
    context: RequestContext,
  ): Promise<import('@hi-harness/contracts').MemoryMaintenanceStatus>;
}
