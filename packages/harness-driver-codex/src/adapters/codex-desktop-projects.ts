import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { join } from 'node:path';
import type { WorkspaceDesktopProjects } from '@hi-harness/harness-adapter/driver';
import { z } from 'zod';

const stateSchema = z.object({
  'local-projects': z
    .record(
      z.string(),
      z.object({
        id: z.string(),
        name: z.string(),
        rootPaths: z.array(z.string()),
      }),
    )
    .optional(),
  'project-order': z.array(z.string()).optional(),
  'pinned-project-ids': z.array(z.string()).optional(),
  'app-server-project-id-by-legacy-project-id-by-host': z
    .record(z.string(), z.record(z.string(), z.string()))
    .optional(),
  'thread-project-assignments': z
    .record(z.string(), z.object({ projectKind: z.string(), projectId: z.string() }))
    .optional(),
  'thread-project-membership-host-ids': z.record(z.string(), z.string()).optional(),
  'projectless-thread-ids': z.array(z.string()).optional(),
});

/** Interpret the current native desktop project index. */
function parseCodexDesktopProjects(text: string, home: string) {
  const state = stateSchema.parse(JSON.parse(text));
  if (!state['local-projects']) return undefined;
  const local = state['local-projects'];
  const mapping =
    state['app-server-project-id-by-legacy-project-id-by-host']?.['local:' + home] ?? {};
  const ids = [
    ...new Set([
      ...(state['pinned-project-ids'] ?? []),
      ...(state['project-order'] ?? []),
      ...Object.keys(local),
    ]),
  ].filter((id) => local[id]);
  const projects = ids.map((id) => ({
    id: mapping[id] ?? 'desktop:' + id,
    name: local[id]!.name,
    rootPaths: local[id]!.rootPaths,
  }));
  const byLegacy = new Map(ids.map((id, i) => [id, projects[i]!.id]));
  const ungrouped = new Set(state['projectless-thread-ids'] ?? []);
  return {
    projects,
    assignment(threadId: string, cwd?: string): string | null | undefined {
      const host = state['thread-project-membership-host-ids']?.[threadId];
      if (host && host !== 'local') return undefined;
      if (ungrouped.has(threadId)) return null;
      const assignment = state['thread-project-assignments']?.[threadId];
      if (assignment) {
        if (assignment.projectKind !== 'local') return undefined;
        return byLegacy.get(assignment.projectId) ?? null;
      }
      // Desktop groups otherwise unassigned local chats by an exact project root.
      // Do not broaden this to arbitrary descendants or select an ambiguous project.
      if (cwd) {
        const matches = projects.filter((p) => p.rootPaths.includes(cwd));
        if (matches.length === 1) return matches[0]!.id;
      }
      return undefined;
    },
  };
}

/** Read native metadata only; absence is not an empty desktop index. */
export async function readCodexDesktopProjects(
  home: string,
): Promise<WorkspaceDesktopProjects | undefined> {
  const file = await open(
    join(home, '.codex-global-state.json'),
    constants.O_RDONLY | constants.O_NONBLOCK,
  ).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return undefined;
    throw new Error('Cannot open native desktop metadata');
  });
  if (!file) return undefined;
  try {
    const limit = 16 * 1024 * 1024;
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > limit)
      throw new Error('Invalid native desktop metadata file');
    const bytes = Buffer.alloc(limit + 1);
    let length = 0;
    while (length < bytes.length) {
      const result = await file.read(bytes, length, bytes.length - length, length);
      if (!result.bytesRead) break;
      length += result.bytesRead;
    }
    if (length > limit) throw new Error('Native desktop metadata exceeds size limit');
    return parseCodexDesktopProjects(
      new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, length)),
      home,
    );
  } finally {
    await file.close();
  }
}
