import { WorkspaceError } from '@hi-harness/harness-adapter/driver';
import { z } from 'zod';
import { NativeRpcError, type Rpc } from './rpc.js';

const projectSchema = z.object({
  id: z.string(),
  name: z.string(),
  roots: z.array(z.object({ path: z.string() })),
  // Codex may omit this field; list order still comes from the native response.
  position: z.number().default(0),
  metadata: z.record(z.string(), z.string()).default({}),
});
export const codexWorkspaceThreadSchema = z.object({
  id: z.string(),
  name: z.string().nullish(),
  model: z.string().nullish(),
  modelProvider: z.string().optional(),
  preview: z.string().optional(),
  projectId: z.string().nullish(),
  cwd: z.string(),
  updatedAt: z.number().optional(),
  status: z.object({ type: z.string() }),
  originator: z.string().nullish(),
  threadSource: z.string().nullish(),
  source: z.unknown().optional(),
});
export type CodexNativeProject = z.infer<typeof projectSchema>;
export type CodexNativeThread = z.infer<typeof codexWorkspaceThreadSchema>;
/** Internal shared protocol surface; execution and metadata use one native writer. */
export function codexWorkspaceProtocol(rpc: Rpc, ready: Promise<unknown>) {
  let closed = false;
  rpc.onExit(() => {
    closed = true;
  });
  async function read(method: string, params: Record<string, unknown>) {
    await ready;
    try {
      return await rpc.request(method, params);
    } catch (error) {
      if (error instanceof NativeRpcError)
        throw new WorkspaceError(
          error.reason === 'active_writer'
            ? 'busy'
            : error.code === -32601
              ? 'unsupported'
              : 'rejected',
        );
      throw error;
    }
  }
  async function mutate<T>(
    method: string,
    params: Record<string, unknown>,
    parse: (value: unknown) => T,
    reconcile?: () => Promise<T | undefined>,
  ): Promise<T> {
    await ready;
    try {
      return parse(await rpc.request(method, params));
    } catch (error) {
      if (error instanceof NativeRpcError)
        throw new WorkspaceError(
          error.reason === 'active_writer'
            ? 'busy'
            : error.code === -32601
              ? 'unsupported'
              : 'rejected',
        );
      // A lost reply is not permission to repeat a write. Only read back the expected state.
      if (reconcile && !closed) {
        try {
          const result = await reconcile();
          if (result !== undefined) return result;
        } catch {
          /* A failed read cannot resolve the original write. */
        }
      }
      throw new WorkspaceError('unknown');
    }
  }
  const projectResult = (value: unknown) =>
    z.object({ project: projectSchema }).parse(value).project;
  const threadResult = (value: unknown) =>
    z.object({ thread: codexWorkspaceThreadSchema }).parse(value).thread;
  const ack = (_value: unknown) => true as const;
  async function projects(cursor?: string, limit = 100) {
    const result = z
      .object({ data: z.array(projectSchema), nextCursor: z.string().nullish() })
      .parse(
        await read('project/list', { cursor, limit, sortKey: 'position', sortDirection: 'asc' }),
      );
    return { items: result.data, nextCursor: result.nextCursor ?? undefined };
  }
  const project = async (projectId: string) =>
    projectResult(await read('project/read', { projectId }));
  const thread = async (threadId: string) => threadResult(await read('thread/read', { threadId }));
  async function threads(input: {
    cursor?: string | undefined;
    limit?: number | undefined;
    projectId?: string | null | undefined;
    archived?: boolean | undefined;
    query?: string | undefined;
    cwd?: string | undefined;
  }) {
    const result = z
      .object({ data: z.array(codexWorkspaceThreadSchema), nextCursor: z.string().nullish() })
      .parse(
        await read('thread/list', {
          cursor: input.cursor,
          limit: input.limit ?? 50,
          ...(input.projectId !== undefined ? { projectId: input.projectId } : {}),
          archived: input.archived ?? false,
          sortKey: 'recency_at',
          modelProviders: [],
          sourceKinds: ['cli', 'vscode', 'appServer'],
          useStateDbOnly: true,
          ...(input.query ? { searchTerm: input.query } : {}),
          ...(input.cwd ? { cwd: input.cwd } : {}),
        }),
      );
    return { items: result.data, nextCursor: result.nextCursor ?? undefined };
  }
  async function allProjects() {
    const items: CodexNativeProject[] = [];
    let cursor: string | undefined;
    do {
      const page = await projects(cursor);
      items.push(...page.items);
      cursor = page.nextCursor;
    } while (cursor);
    return items;
  }
  async function containsThread(threadId: string, archived: boolean, cwd?: string) {
    let cursor: string | undefined;
    do {
      const page = await threads({ cursor, archived, cwd });
      if (page.items.some((t) => t.id === threadId)) return true;
      cursor = page.nextCursor;
    } while (cursor);
    return false;
  }
  return {
    projects,
    project,
    thread,
    containsThread,
    async createProject(input: {
      name: string;
      roots: { path: string }[];
      idempotencyKey: string;
      metadata: Record<string, string>;
      receiptMetadataKey?: string;
      threads?: string[];
    }) {
      const { receiptMetadataKey, ...request } = input;
      return mutate(
        request.threads ? 'project/import' : 'project/create',
        request,
        projectResult,
        async () => {
          if (
            receiptMetadataKey === undefined ||
            !Object.hasOwn(request.metadata, receiptMetadataKey) ||
            request.metadata[receiptMetadataKey] !== request.idempotencyKey
          )
            return undefined;
          const matches = (await allProjects()).filter(
            (project) =>
              Object.hasOwn(project.metadata, receiptMetadataKey) &&
              project.metadata[receiptMetadataKey] === request.idempotencyKey,
          );
          return matches.length === 1 ? matches[0] : undefined;
        },
      );
    },
    async updateProject(input: { projectId: string; name: string; roots: { path: string }[] }) {
      return mutate('project/update', input, projectResult, async () => {
        const current = await project(input.projectId);
        return current.name === input.name &&
          JSON.stringify(current.roots) === JSON.stringify(input.roots)
          ? current
          : undefined;
      });
    },
    moveProject: (projectId: string, beforeProjectId: string | null) =>
      mutate('project/move', { projectId, beforeProjectId }, ack, async () => {
        const items = await allProjects();
        const index = items.findIndex((p) => p.id === projectId);
        return index >= 0 && (items[index + 1]?.id ?? null) === beforeProjectId ? true : undefined;
      }),
    deleteProject: (projectId: string) =>
      mutate('project/delete', { projectId }, ack, async () =>
        !(await allProjects()).some((p) => p.id === projectId) ? true : undefined,
      ),
    threads,
    createThread: (input: {
      projectId: string | null;
      cwd?: string;
      runtimeWorkspaceRoots?: string[];
    }) =>
      mutate('thread/start', { ...input, ephemeral: false, historyMode: 'legacy' }, threadResult),
    renameThread: (threadId: string, name: string) =>
      mutate('thread/name/set', { threadId, name }, ack, async () =>
        (await thread(threadId)).name === name ? true : undefined,
      ),
    assignThread: (threadId: string, projectId: string | null) =>
      mutate('thread/metadata/update', { threadId, projectId: projectId ?? '' }, ack, async () =>
        ((await thread(threadId)).projectId ?? null) === projectId ? true : undefined,
      ),
    archiveThread: (threadId: string) =>
      mutate('thread/archive', { threadId }, ack, async () =>
        (await containsThread(threadId, true)) ? true : undefined,
      ),
    unarchiveThread: (threadId: string) =>
      mutate('thread/unarchive', { threadId }, ack, async () =>
        (await containsThread(threadId, false)) ? true : undefined,
      ),
    deleteThread: (threadId: string) =>
      mutate('thread/delete', { threadId }, ack, async () =>
        !(await containsThread(threadId, false)) && !(await containsThread(threadId, true))
          ? true
          : undefined,
      ),
  };
}
