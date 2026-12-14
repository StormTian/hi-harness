import type { StorageService } from '@hi-harness/storage';
import type { RequestContext } from '@hi-harness/contracts';
const modelForks = 'codex-sidechat-model-forks';
export async function rememberCodexModelFork(
  storage: StorageService,
  context: RequestContext,
  rootId: string,
  forkId: string,
) {
  await storage.transaction(context, async (tx) => {
    const rootKey = 'root:' + rootId;
    const previous = await tx.get(modelForks, rootKey);
    await tx.put(modelForks, { id: forkId, value: rootId, expectedRevision: null });
    await tx.put(modelForks, {
      id: rootKey,
      value: forkId,
      expectedRevision: previous?.revision ?? null,
    });
    if (!(await tx.get(modelForks, 'enabled')))
      await tx.put(modelForks, { id: 'enabled', value: true, expectedRevision: null });
  });
}
