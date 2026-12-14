import { join } from 'node:path';
import { readLocalConfigText, writePrivateTextFile } from '@hi-harness/fs';

/** Only a missing new file permits fallback; malformed state never selects stale state. */
export async function readRuntimeState(dataRoot: string): Promise<{ url: string }> {
  const current = await readLocalConfigText(join(dataRoot, 'runtime-state.json'), {
    optional: true,
  });
  const contents = current ?? (await readLocalConfigText(join(dataRoot, 'runtime.json')));
  try {
    const state = JSON.parse(contents!);
    if (
      typeof state?.url !== 'string' ||
      !['http:', 'https:'].includes(new URL(state.url).protocol)
    )
      throw new Error();
    return { url: state.url };
  } catch {
    throw new Error('invalid_runtime_state');
  }
}

export function writeRuntimeState(dataRoot: string, url: string): Promise<void> {
  return writePrivateTextFile(join(dataRoot, 'runtime-state.json'), JSON.stringify({ url }));
}
