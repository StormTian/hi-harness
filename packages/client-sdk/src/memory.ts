import type {
  UpsertMemoryInput,
  DesktopEmbeddingChange,
  DesktopEmbeddingStatus,
  BrowseMemoriesInput,
  MemoryListResult,
  MemoryGraphResult,
  RecallMemoryInput,
  DeleteMemoryInput,
  MemoryWriteReceipt,
  MemoryRecallResult,
  MemoryDocument,
  MemoryTombstone,
  MemoryDeleteReceipt,
  MemoryServiceStatus,
  MemoryGraphRetryResult,
  ClaimRecentWindowInput,
  DeleteRecentJsonlInput,
  FinishRecentWindowInput,
  ImportRecentJsonlInput,
  ImportRecentJsonlReceipt,
  IngestRecentMessagesInput,
  ListRecentMemoryInput,
  RecallRecentJsonlInput,
  RecallRecentMessagesInput,
  RecentJsonlChunk,
  RecentMemoryPage,
  RecentMessageHit,
  RecentMessageReceipt,
  RecentWindowClaim,
} from '@hi-harness/contracts';
import type { ChatTransport } from './chat.js';

/** Uses the caller's existing authenticated transport; never retries mutations automatically. */
export function createMemoryClient(transport: ChatTransport) {
  return {
    embeddingSettings: async () =>
      (await transport.request('/v1/memory-store/embedding/settings')) as DesktopEmbeddingStatus,
    setEmbeddingSettings: async (input: DesktopEmbeddingChange) =>
      (await transport.request(
        '/v1/memory-store/embedding/settings',
        'POST',
        input,
      )) as DesktopEmbeddingStatus,
    conflicts: async (memoryId: string) =>
      (await transport.request(
        '/v1/memories/' + encodeURIComponent(memoryId) + '/conflicts',
      )) as import('@hi-harness/contracts').MemoryConflictResult,
    list: async (input: BrowseMemoriesInput = {}) =>
      (await transport.request('/v1/memories/list', 'POST', input)) as MemoryListResult,
    graph: async (input: Omit<BrowseMemoriesInput, 'cursor'> = {}) =>
      (await transport.request('/v1/memories/graph', 'POST', input)) as MemoryGraphResult,
    upsert: async (input: UpsertMemoryInput) =>
      (await transport.request('/v1/memories', 'POST', input)) as MemoryWriteReceipt,
    recall: async (input: RecallMemoryInput) =>
      (await transport.request('/v1/memories/recall', 'POST', input)) as MemoryRecallResult,
    ingestRecentMessages: async (input: IngestRecentMessagesInput) =>
      (await transport.request('/v1/memory-store/recent/ingest', 'POST', input)) as {
        items: readonly RecentMessageReceipt[];
      },
    importRecentJsonl: async (input: ImportRecentJsonlInput) =>
      (await transport.request(
        '/v1/memory-store/recent/jsonl/import',
        'POST',
        input,
      )) as ImportRecentJsonlReceipt,
    deleteRecentJsonl: async (input: DeleteRecentJsonlInput) =>
      (await transport.request('/v1/memory-store/recent/jsonl/delete', 'POST', input)) as {
        id: string;
        deleted: true;
      },
    recallRecentJsonl: async (input: RecallRecentJsonlInput) =>
      (await transport.request('/v1/memory-store/recent/jsonl/recall', 'POST', input)) as {
        items: readonly RecentJsonlChunk[];
      },
    listRecentMemory: async (input: ListRecentMemoryInput = {}) =>
      (await transport.request('/v1/memory-store/recent/list', 'POST', input)) as RecentMemoryPage,
    recallRecentMessages: async (input: RecallRecentMessagesInput) =>
      (await transport.request('/v1/memory-store/recent/recall', 'POST', input)) as {
        items: readonly RecentMessageHit[];
      },
    claimRecentWindow: async (input: ClaimRecentWindowInput) =>
      (await transport.request(
        '/v1/memory-store/recent/windows/claim',
        'POST',
        input,
      )) as RecentWindowClaim | null,
    finishRecentWindow: async (input: FinishRecentWindowInput) =>
      (await transport.request('/v1/memory-store/recent/windows/finish', 'POST', input)) as {
        ok: true;
      },
    get: async (memoryId: string) =>
      (await transport.request('/v1/memories/' + encodeURIComponent(memoryId))) as
        | MemoryDocument
        | MemoryTombstone,
    remove: async ({ memoryId, ...input }: DeleteMemoryInput) =>
      (await transport.request(
        '/v1/memories/' + encodeURIComponent(memoryId) + '/delete',
        'POST',
        input,
      )) as MemoryDeleteReceipt,
    status: async () => (await transport.request('/v1/memory-store/status')) as MemoryServiceStatus,
    setGraphEnabled: async (input: { enabled: boolean }) =>
      (await transport.request('/v1/memory-store/graph/settings', 'POST', input)) as {
        enabled: boolean;
      },
    retryGraph: async () =>
      (await transport.request(
        '/v1/memory-store/graph/retry',
        'POST',
        {},
      )) as MemoryGraphRetryResult,
    /** Starts graph maintenance (entity merges, cross-source causes); returns at once. */
    maintain: async () =>
      (await transport.request(
        '/v1/memory-store/maintenance',
        'POST',
        {},
      )) as import('@hi-harness/contracts').MemoryMaintenanceStatus,
    maintenance: async () =>
      (await transport.request(
        '/v1/memory-store/maintenance',
      )) as import('@hi-harness/contracts').MemoryMaintenanceStatus,
  };
}
export type MemoryClient = ReturnType<typeof createMemoryClient>;
