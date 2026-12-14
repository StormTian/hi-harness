import type { RequestContext, ToolInvocation } from '@hi-harness/contracts';
import type { SqliteStorageHandle } from '@hi-harness/storage';
import { fileModifiedAt } from '@hi-harness/fs';
import {
  CorruptPairingFileError,
  readPairingFile,
  resetCorruptPairingFile,
} from './pairing-file.js';
import type { BrowserOperations } from './operations.js';
import { disconnectBrowserActivity } from './activity.js';
import type { createBrowserCompanion } from './companion.js';

type Ports = Omit<BrowserOperations, 'actions'> & {
  storage: Pick<SqliteStorageHandle, 'transaction' | 'tasks'>;
};
export const localChromeConnection = {
  open(root: string, ports: Ports, pairingFile: string) {
    let companion: ReturnType<typeof createBrowserCompanion> | undefined;
    let loading: Promise<NonNullable<typeof companion>> | undefined;
    let startup: Promise<void> | undefined;
    let failedAt: number | null | undefined;
    let closed = false;
    function load() {
      return (loading ??= Promise.all([import('./companion.js'), import('./actions.js')])
        .then(([{ createBrowserCompanion }, { createBrowserActions }]) => {
          return (companion = createBrowserCompanion(
            root,
            { ...ports, actions: createBrowserActions(ports.storage) },
            pairingFile,
          ));
        })
        .catch((e) => {
          loading = undefined;
          throw e;
        }));
    }
    function restore(retry = false) {
      if (retry && failedAt !== undefined) {
        startup = undefined;
        failedAt = undefined;
      }
      if (startup) return startup;
      startup = (async () => {
        const saved = await readPairingFile(pairingFile);
        if (saved && !closed) {
          const backend = await load();
          if (!closed) await backend.restore(saved);
        }
      })().catch(async (e) => {
        if (closed) return;
        failedAt = (await fileModifiedAt(pairingFile))?.getTime() ?? null;
        throw e;
      });
      return startup;
    }
    return {
      restore,
      paired: (ctx: RequestContext) => !closed && (companion?.live.paired(ctx) ?? false),
      async invoke(ctx: RequestContext, call: ToolInvocation) {
        const { invokeBrowserTool } = await import('./tool-plugin.js');
        return invokeBrowserTool(closed ? undefined : companion?.live, ctx, call);
      },
      async state(ctx: RequestContext) {
        const repaired =
          failedAt !== undefined &&
          ((await fileModifiedAt(pairingFile))?.getTime() ?? null) !== failedAt;
        try {
          await restore(repaired);
        } catch (error) {
          if (!(error instanceof CorruptPairingFileError)) throw error;
          return { corrupt: true, waiting: false, connected: false, ready: false };
        }
        return companion?.state(ctx) ?? { waiting: false, connected: false, ready: false };
      },
      async issue(ctx: RequestContext, bearer: string, language: 'en' | 'zh-CN') {
        await restore(true);
        const backend = await load();
        if (closed) throw Error('browser_closed');
        return backend.issue(ctx, bearer, language);
      },
      async revoke(ctx: RequestContext, repair = false) {
        if (repair) {
          try {
            await restore(true);
          } catch (error) {
            if (!(error instanceof CorruptPairingFileError)) throw error;
            await resetCorruptPairingFile(pairingFile);
            await restore(true);
          }
          await disconnectBrowserActivity(ports.channels(), ctx).catch((error) =>
            ports.maintenanceError?.(error),
          );
          return;
        }
        await restore(true);
        if (companion) await companion.revoke(ctx);
        else
          await disconnectBrowserActivity(ports.channels(), ctx).catch((error) =>
            ports.maintenanceError?.(error),
          );
      },
      async close() {
        closed = true;
        companion?.cancelRestore();
        await startup?.catch(() => {});
        await loading?.catch(() => {});
        await companion?.close();
      },
    };
  },
};
