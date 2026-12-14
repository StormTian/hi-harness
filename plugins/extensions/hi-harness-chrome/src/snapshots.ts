import { join } from 'node:path';
import { createHash } from 'node:crypto';
import type { z } from 'zod';
import {
  canonicalWorkspaceRoot,
  prepareAgentWorkspace,
  WorkspaceReadError,
  ensurePrivateDirectory,
  listRegularFiles,
  fileModifiedAt,
  expirePrivateSnapshot,
  retainPrivateSnapshot,
} from '@hi-harness/fs';
import type { pageSnapshot } from './browser-state.js';

export const day = 86_400_000;
const header = '<!-- hi harness browser snapshot -->';
const automatic =
  /^(?:[a-f0-9]{64}|[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12})\.md$/;
export function pageSnapshotFile(
  workspace: string,
  page: { url: string; title: string },
  snap: z.infer<typeof pageSnapshot>,
) {
  const text = [
    header,
    '# ' + page.title,
    page.url,
    '## Visible in the tab',
    snap.viewportText,
    snap.markdown,
    ...(snap.truncated ? ['Capture reached its text limit.'] : []),
  ].join('\n\n');
  const name = createHash('sha256').update(text).digest('hex') + '.md';
  return {
    path: join(workspace, 'browser-context', name),
    async retain() {
      await prepareAgentWorkspace(workspace);
      const directory = join(await canonicalWorkspaceRoot(workspace), 'browser-context');
      await ensurePrivateDirectory(directory);
      const file = join(directory, name);
      await retainPrivateSnapshot(file, text);
      return file;
    },
  };
}
export function retainPage(...args: Parameters<typeof pageSnapshotFile>) {
  return pageSnapshotFile(...args).retain();
}
export async function pruneBrowserSnapshots(
  workspace: string,
  busy: () => Promise<boolean>,
  now = Date.now(),
  signal?: AbortSignal,
) {
  if (signal?.aborted) return;
  let root: string;
  try {
    root = await canonicalWorkspaceRoot(workspace);
  } catch (e) {
    if (e instanceof WorkspaceReadError && e.code === 'not_found') return;
    throw e;
  }
  const directory = join(root, 'browser-context');
  if (!(await fileModifiedAt(directory))) return;
  await ensurePrivateDirectory(directory);
  const cutoff = now - 7 * day;
  let idle = false;
  if (signal?.aborted) return;
  for (const name of await listRegularFiles(directory)) {
    if (signal?.aborted) return;
    if (!automatic.test(name)) continue;
    const file = join(directory, name),
      modified = await fileModifiedAt(file);
    if (!modified || modified.getTime() >= cutoff) continue;
    if (!idle) {
      if (signal?.aborted || (await busy())) return;
      idle = true;
    }
    await expirePrivateSnapshot(file, cutoff, (text) => {
      if (text.startsWith(header + '\n')) return true;
      if (!text.startsWith('# ')) return false;
      // A legacy title or URL can be longer than the prefix.
      if (/^# [^\n]*\n\nhttps?:\/\/[^\n]+\n\n(?:Selected: )?\d{4}-\d\d-\d\dT/.test(text))
        return true;
      return text.split('\n', 6).length < 6 ? undefined : false;
    });
  }
}
