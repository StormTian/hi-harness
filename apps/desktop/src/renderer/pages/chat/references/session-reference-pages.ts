import type {
  Page,
  SessionReferenceItem,
  SessionReferenceProjectPage,
  SessionReferenceProjectsInput,
  SessionReferenceSource,
} from '@hi-harness/contracts';

export const referenceMenuLimit = 3;

export function isSearchableReferenceSource(source: SessionReferenceSource) {
  return source.searchable === true;
}

export type ReadSessions = (input: {
  sourceId: string;
  query: string;
  cursor?: string;
}) => Promise<Page<SessionReferenceItem>>;

/** Reuse the warmed first page within this composer and identity, never reference bodies. */
export function createReferenceSessionReader(read: ReadSessions, identity: () => string | null) {
  let scope = identity();
  const firstPages = new Map<string, { result: ReturnType<ReadSessions>; expiresAt: number }>();
  return (input: Parameters<ReadSessions>[0]) => {
    const current = identity();
    if (current !== scope) {
      scope = current;
      firstPages.clear();
    }
    if (input.query || input.cursor) return read(input);
    const cached = firstPages.get(input.sourceId);
    if (cached && cached.expiresAt > Date.now()) return cached.result;
    const entry = { result: read(input), expiresAt: Infinity };
    firstPages.set(input.sourceId, entry);
    void entry.result.then(
      () => {
        entry.expiresAt = Date.now() + 30_000;
      },
      () => {
        if (firstPages.get(input.sourceId) === entry) firstPages.delete(input.sourceId);
      },
    );
    return entry.result;
  };
}

export interface ReferencePage {
  source: SessionReferenceSource;
  items: readonly SessionReferenceItem[];
  nextCursor: string | undefined;
  failed: boolean;
}

/** Each source has its own cursor; a failed source must not discard the others. */
export async function loadReferencePages(
  sources: readonly SessionReferenceSource[],
  query: string,
  read: ReadSessions,
  previous?: readonly ReferencePage[],
  onPage?: (page: ReferencePage) => void,
): Promise<ReferencePage[]> {
  const pages =
    previous ??
    sources.map((source) => ({ source, items: [], nextCursor: undefined, failed: false }));
  return Promise.all(
    pages.map(async (page) => {
      if (previous && !page.nextCursor) return page;
      let next: ReferencePage;
      try {
        const result = await read({
          sourceId: page.source.id,
          query,
          ...(page.nextCursor ? { cursor: page.nextCursor } : {}),
        });
        const unique = new Map([...page.items, ...result.items].map((item) => [item.id, item]));
        next = {
          source: page.source,
          items: [...unique.values()],
          nextCursor: result.nextCursor,
          failed: false,
        };
      } catch {
        next = { ...page, failed: true };
      }
      onPage?.(next);
      return next;
    }),
  );
}

/** Keep sources grouped, including when several configurations share one source label. */
export function referenceGroups(pages: readonly ReferencePage[]) {
  const groups = new Map<string, ReferencePage[]>();
  for (const page of pages) {
    const group = groups.get(page.source.label) ?? [];
    group.push(page);
    groups.set(page.source.label, group);
  }
  return [...groups].map(([label, pages]) => {
    const items = pages.flatMap(({ source, items }) => items.map((item) => ({ ...item, source })));
    items.sort(
      (a, b) =>
        (b.updatedAt ? Date.parse(b.updatedAt) : 0) - (a.updatedAt ? Date.parse(a.updatedAt) : 0),
    );
    return { label, pages, items };
  });
}

export type ReadProjects = (
  input: SessionReferenceProjectsInput,
) => Promise<SessionReferenceProjectPage[]>;

type LibraryItems = ReturnType<typeof referenceGroups>[number]['items'];
interface LibrarySectionBase {
  key: string;
  items: LibraryItems;
}
export interface LibraryProject extends LibrarySectionBase {
  source: SessionReferenceSource;
  project: SessionReferenceProjectPage['project'];
  nextCursor?: string;
}
interface LibrarySource extends LibrarySectionBase {
  pages: ReferencePage[];
}
export type LibrarySection = LibraryProject | LibrarySource;

/** Flat native cursors can span multiple projects. Group the loaded rows without consuming the next page. */
export function libraryProjectGroups(section: LibrarySection) {
  if ('project' in section)
    return [{ key: section.key, project: section.project, items: section.items }];
  if (!section.items.some((item) => item.source.profileId && item.project))
    return [{ key: section.key, project: undefined, items: section.items }];
  const groups = new Map<
    string,
    { key: string; project: SessionReferenceItem['project'] | null; items: LibraryItems }
  >();
  for (const item of section.items) {
    const key = JSON.stringify([item.source.id, item.project?.id]);
    let group = groups.get(key);
    if (!group) {
      group = { key, project: item.project ?? null, items: [] };
      groups.set(key, group);
    }
    group.items.push(item);
  }
  return [...groups.values()];
}

export async function loadReferenceLibrary(
  sources: readonly SessionReferenceSource[],
  query: string,
  readSessions: ReadSessions,
  readProjects: ReadProjects,
): Promise<{ sections: LibrarySection[]; failed: boolean }> {
  const [flat, grouped] = await Promise.all([
    loadReferencePages(
      sources.filter((source) => !source.hasProjects),
      query,
      readSessions,
    ),
    Promise.allSettled(
      sources
        .filter((source) => source.hasProjects)
        .map(async (source) => {
          const groups = await readProjects({ sourceId: source.id, query });
          return groups.map(
            ({ project, items, nextCursor }): LibraryProject => ({
              key: JSON.stringify([source.id, project?.id ?? null]),
              source,
              project,
              items: items.map((item) => ({ ...item, source })),
              ...(nextCursor ? { nextCursor } : {}),
            }),
          );
        }),
    ),
  ]);
  const projects = grouped.flatMap((result) => (result.status === 'fulfilled' ? result.value : []));
  projects.sort(
    (a, b) =>
      Number(b.project !== null) - Number(a.project !== null) ||
      (b.items[0]?.updatedAt ?? '').localeCompare(a.items[0]?.updatedAt ?? ''),
  );
  const source = referenceGroups(flat)[0];
  return {
    sections: [
      ...projects,
      ...(source ? [{ key: 'source', pages: flat, items: source.items }] : []),
    ],
    failed: flat.some((page) => page.failed) || grouped.some(({ status }) => status === 'rejected'),
  };
}

export async function expandReferenceProject(
  section: LibraryProject,
  query: string,
  readProjects: ReadProjects,
): Promise<LibraryProject> {
  const [page] = await readProjects({
    sourceId: section.source.id,
    query,
    projectId: section.project?.id ?? null,
    cursor: section.nextCursor,
  });
  const unique = new Map(section.items.map((item) => [item.id, item]));
  for (const item of page?.items ?? []) unique.set(item.id, { ...item, source: section.source });
  const { nextCursor: _previousCursor, ...rest } = section;
  return {
    ...rest,
    items: [...unique.values()],
    ...(page?.nextCursor ? { nextCursor: page.nextCursor } : {}),
  };
}
