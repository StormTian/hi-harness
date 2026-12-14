import { createHash } from 'node:crypto';
import {
  ApplicationError,
  type ComputerUseAppGrant,
  type RequestContext,
} from '@hi-harness/contracts';
import type { StorageService } from '@hi-harness/storage';

export interface ComputerUseAccess {
  allowed(
    context: RequestContext,
    profileId: string,
    server: string,
    appId: string,
  ): Promise<boolean>;
  remember(
    context: RequestContext,
    grant: Omit<ComputerUseAppGrant, 'id' | 'createdAt'>,
  ): Promise<void>;
  list(context: RequestContext): Promise<ComputerUseAppGrant[]>;
  revoke(context: RequestContext, id: string): Promise<void>;
}
const collection = 'computer-use-app-grants';
type SavedGrant = ComputerUseAppGrant & { principalId: string };
const key = (context: RequestContext, profile: string, server: string, app: string) =>
  createHash('sha256')
    .update(JSON.stringify([context.principalId, profile, server, app]))
    .digest('hex');

/** Use the raw product store: plugins and model tools cannot create application grants. */
export function createComputerUseAccess(storage: StorageService): ComputerUseAccess {
  return {
    allowed: (context, profileId, server, appId) =>
      storage.transaction(
        context,
        async (tx) =>
          (await tx.get<SavedGrant>(collection, key(context, profileId, server, appId)))?.value
            .principalId === context.principalId,
      ),
    remember: (context, grant) =>
      storage.transaction(context, async (tx) => {
        const id = key(context, grant.profileId, grant.server, grant.appId);
        const previous = await tx.get<SavedGrant>(collection, id);
        await tx.put(collection, {
          id,
          expectedRevision: previous?.revision ?? null,
          value: {
            ...grant,
            id,
            principalId: context.principalId,
            createdAt: previous?.value.createdAt ?? new Date().toISOString(),
          },
        });
      }),
    list: (context) =>
      storage.transaction(context, async (tx) => {
        const grants: ComputerUseAppGrant[] = [];
        let cursor: string | undefined;
        do {
          const page = await tx.list<SavedGrant>(collection, {
            limit: 100,
            ...(cursor ? { cursor } : {}),
          });
          for (const { value } of page.items)
            if (value.principalId === context.principalId) {
              const { principalId: _, ...grant } = value;
              grants.push(grant);
            }
          cursor = page.nextCursor;
        } while (cursor);
        return grants;
      }),
    revoke: (context, id) =>
      storage.transaction(context, async (tx) => {
        const record = await tx.get<SavedGrant>(collection, id);
        if (!record || record.value.principalId !== context.principalId)
          throw new ApplicationError('not_found', 'Application grant not found');
        await tx.delete(collection, id);
      }),
  };
}
