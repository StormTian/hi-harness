import path from 'node:path';
import { canonicalWorkspaceRoot, resolveWorkspaceFile, WorkspaceReadError } from '@hi-harness/fs';

/** Resolve a chat reference using only the roots authorized for the current conversation. */
export async function resolveBrowserFile(roots: readonly string[], filename: string) {
  for (const root of new Set(roots)) {
    try {
      const canonical = await canonicalWorkspaceRoot(root);
      const relative = (
        path.isAbsolute(filename)
          ? [root, canonical].map((base) => path.relative(base, filename))
          : [filename]
      ).find(
        (value) =>
          value && value !== '..' && !value.startsWith('..' + path.sep) && !path.isAbsolute(value),
      );
      if (relative) return await resolveWorkspaceFile(canonical, relative);
    } catch (error) {
      if (!(error instanceof WorkspaceReadError && error.code === 'not_found')) throw error;
    }
  }
}
