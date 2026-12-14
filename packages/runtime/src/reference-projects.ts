import {
  ApplicationError,
  type SessionReferenceItem,
  type SessionReferenceProjectPage,
  type SessionReferenceProjectsInput,
} from '@hi-harness/contracts';
import {
  WorkspaceError,
  type Harness,
  type WorkspaceProject,
  type HistoryReference,
} from '@hi-harness/harness-adapter';
import { createLogger } from '@hi-harness/observability';
type Threads = HistoryReference[];
const projectPageSize = 5;

async function projectResolver(harness: Harness) {
  const workspace = await harness.workspace();
  const desktop = await workspace.desktopProjects();
  const names = new Map(desktop?.projects.map(({ id, name }) => [id, name]));
  const checked = new Set(names.keys());
  function add(project: WorkspaceProject) {
    checked.add(project.id);
    if (!desktop || project.metadata.hhOperationId) names.set(project.id, project.name);
  }
  return {
    names,
    async loadCatalog() {
      let cursor: string | undefined;
      do {
        try {
          const page = await workspace.projects(cursor);
          page.items.forEach(add);
          if (page.nextCursor && page.nextCursor === cursor)
            throw new Error('Native project cursor did not advance');
          cursor = page.nextCursor;
        } catch (error) {
          if (!(error instanceof WorkspaceError) || error.code !== 'unsupported') throw error;
          return;
        }
      } while (cursor);
    },
    async resolve(threads: Threads): Promise<SessionReferenceItem[]> {
      const entries = threads.map(({ id, title, updatedAt, cwd, projectId }) => {
        const assignment = desktop?.assignment(id, projectId ? undefined : cwd);
        return {
          id,
          title,
          ...(updatedAt ? { updatedAt } : {}),
          projectId: assignment === undefined ? projectId : assignment,
        };
      });
      await Promise.all(
        [...new Set(entries.map(({ projectId }) => projectId))].map(async (id) => {
          if (!id || checked.has(id)) return;
          checked.add(id);
          try {
            add(await workspace.project(id));
          } catch (error) {
            if (!(error instanceof WorkspaceError) || error.code === 'busy') throw error;
            createLogger('runtime-history').warn('reference_project_unavailable', {
              reason: error.code,
            });
          }
        }),
      );
      return entries.map(({ projectId, ...item }) => {
        const name = projectId ? names.get(projectId) : undefined;
        return { ...item, ...(projectId && name ? { project: { id: projectId, name } } : {}) };
      });
    },
  };
}

export async function listReferencePage(harness: Harness, query: string, cursor?: string) {
  const page = await harness.searchReferences({ query, ...(cursor ? { cursor } : {}) });
  if (!page.items.length) return { ...page, items: [] };
  const projects = await projectResolver(harness);
  return { ...page, items: await projects.resolve(page.items) };
}

export async function listReferenceProjects(
  harness: Harness,
  { query = '', projectId, cursor: after }: Omit<SessionReferenceProjectsInput, 'sourceId'>,
): Promise<SessionReferenceProjectPage[]> {
  const projects = await projectResolver(harness);
  const groups = new Map<string | null, SessionReferenceItem[]>();
  if (projectId === undefined && !query) {
    await projects.loadCatalog();
    for (const id of projects.names.keys()) groups.set(id, []);
  }

  // Native pages are ordered by updated_at. Only retain five rows and one lookahead per project.
  const seen = new Set<string>();
  let passedAnchor = after === undefined;
  let cursor: string | undefined;
  do {
    const page = await harness.searchReferences({
      query,
      limit: 100,
      ...(cursor ? { cursor } : {}),
    });
    for (const item of await projects.resolve(page.items)) {
      if (seen.has(item.id)) continue;
      seen.add(item.id);
      const id = item.project?.id ?? null;
      if (projectId !== undefined && id !== projectId) continue;
      if (!passedAnchor) {
        if (item.id === after) passedAnchor = true;
        continue;
      }
      const items = groups.get(id) ?? [];
      if (items.length <= projectPageSize) items.push(item);
      groups.set(id, items);
    }
    if (projectId !== undefined && (groups.get(projectId)?.length ?? 0) > projectPageSize) break;
    cursor = page.nextCursor;
  } while (cursor);

  if (!passedAnchor) throw new ApplicationError('not_found', '当前列表已变更，请重新搜索会话');

  return [...groups]
    .sort(
      ([a, left], [b, right]) =>
        Number(b !== null) - Number(a !== null) ||
        (right[0]?.updatedAt ?? '').localeCompare(left[0]?.updatedAt ?? ''),
    )
    .map(([id, all]) => {
      const items = all.slice(0, projectPageSize);
      const project = id === null ? null : { id, name: projects.names.get(id)! };
      return {
        project,
        items,
        ...(all.length > projectPageSize ? { nextCursor: items[projectPageSize - 1]!.id } : {}),
      };
    });
}
