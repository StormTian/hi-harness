import { canonical, type Extension, type Harness } from '@hi-harness/harness-adapter';

export const memoryGetDescription =
  '读取召回记忆全文或核查原文证据。仅在相关记忆确实缺少确切答案或两条记忆给出明确互斥数字/事实时，用本轮召回原样提供的短标签数组 ids 及聚焦 query 批量获取逐字证据与关联原文片段；也可传 path（本轮召回提供的短标签、local/<memoryId> 或 remote/memory/<file>.md）读取全文，from 从1起（可传 memory_search 返回的 fromLine），lines最多120。';

// Codex persists the exact tool description in threads created before scoped recall tags.
export const legacyMemoryGetDescription =
  '读取召回记忆全文或核查原文证据。仅在相关记忆确实缺少确切答案或两条记忆给出明确互斥数字/事实时，用短标签数组 ids（如 ["M1","M3"]）及聚焦 query 批量获取逐字证据与关联原文片段；也可传 path（短标签 "M1"、local/<memoryId> 或 remote/memory/<file>.md）读取全文，from 从1起（可传 memory_search 返回的 fromLine），lines最多120。';

/** Bind the historical wording only on this thread. The Adapter still checks the full catalog. */
export async function bindCodexMemoryGet(
  harness: Pick<Harness, 'describeActions'>,
  nativeSessionId: string,
  extension: Extension,
): Promise<Extension> {
  const tools = extension.tools;
  const current = tools?.find((tool) => tool.name === 'memory_get');
  if (!tools || current?.description !== memoryGetDescription) return extension;

  const { inheritedTools } = await harness.describeActions({ nativeSessionId });
  const source = inheritedTools?.find((tool) => tool.name === current.name);
  if (
    source?.description !== legacyMemoryGetDescription ||
    canonical(source.inputSchema) !== canonical(current.inputSchema)
  )
    return extension;

  return {
    ...extension,
    tools: tools.map((tool) =>
      tool === current ? { ...tool, description: legacyMemoryGetDescription } : tool,
    ),
  };
}
