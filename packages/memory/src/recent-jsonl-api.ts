import type {
  DataScope,
  ImportRecentJsonlReceipt,
  RecentJsonlChunk,
  RecentJsonlFormat,
  RecentMemoryPage,
} from '@hi-harness/contracts';

export interface RecentJsonlStore {
  importBatch(
    scope: DataScope,
    input: {
      importKey: string;
      format: RecentJsonlFormat;
      startLine: number;
      nextLine: number;
      hash: string;
      skippedRecords: number;
      chunks: readonly (Omit<RecentJsonlChunk, 'id' | 'chunkId'> & { searchText: string })[];
    },
    now: number,
  ): Promise<ImportRecentJsonlReceipt>;
  remove(scope: DataScope, id: string, chunkIds?: readonly string[]): Promise<boolean>;
  recall(
    scope: DataScope,
    input: { ids?: readonly string[]; terms: readonly string[]; limit: number },
  ): Promise<RecentJsonlChunk[]>;
  list(
    scope: DataScope,
    input: { limit: number; cursor?: string; ids?: readonly string[] },
    now: number,
  ): Promise<RecentMemoryPage>;
}
