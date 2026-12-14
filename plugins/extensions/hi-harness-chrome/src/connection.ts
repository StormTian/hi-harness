import { join } from 'node:path';
import {
  ApplicationError,
  type JsonValue,
  type RequestContext,
  type ToolInvocation,
} from '@hi-harness/contracts';
import { fileModifiedAt, isLocalRegularFile } from '@hi-harness/fs';
import type { PluginRegistration } from '@hi-harness/plugin-sdk';
import type { SqliteStorageHandle } from '@hi-harness/storage';
import type { BrowserOperations } from './operations.js';
import { syncBundledExtension } from './extension-folder.js';

export type BrowserConnectionPorts = Omit<BrowserOperations, 'actions'> & {
  storage: Pick<SqliteStorageHandle, 'transaction' | 'tasks'>;
  resourcesDir?: string;
  maintenanceError?(error: unknown): void;
};

type BrowserBackend = ReturnType<typeof import('./local.js').localChromeConnection.open>;

// Match the extension's native request budget, including loading the local backend.
const browserRequestTimeoutMs = 35_000;

async function waitForBrowser<T>(signal: AbortSignal, operation: () => T | Promise<T>): Promise<T> {
  if (signal.aborted) throw new ApplicationError('unavailable', 'Browser connection unavailable');
  let stop!: () => void;
  const stopped = new Promise<never>((_, reject) => {
    stop = () => reject(new ApplicationError('unavailable', 'Browser connection unavailable'));
    signal.addEventListener('abort', stop, { once: true });
  });
  try {
    return await Promise.race([operation(), stopped]);
  } finally {
    signal.removeEventListener('abort', stop);
  }
}

/** Load the local Chrome side-chat backend lazily while syncing any bundled unpacked extension. */
export function openBrowserConnection(
  root: string,
  ports: BrowserConnectionPorts,
  load: () => Promise<typeof import('./local.js').localChromeConnection> = async () =>
    (await import('./local.js')).localChromeConnection,
) {
  let backend: BrowserBackend | undefined;
  let loading: Promise<BrowserBackend | undefined> | undefined;
  let extensionSync: Promise<string | undefined> | undefined;
  let syncedExtension: { path: string; sourceManifestMtimeMs: number | null } | undefined;
  const pairingFile = join(root, 'browser', 'hi-harness-chrome.json');
  const extensionSourceDir = ports.resourcesDir
    ? join(ports.resourcesDir, 'browser-extension')
    : undefined;
  const sourceManifest = extensionSourceDir ? join(extensionSourceDir, 'manifest.json') : undefined;
  const extensionDir = join(root, 'browser', 'extension');
  const targetManifest = join(extensionDir, 'manifest.json');
  let saved: Promise<boolean> | undefined;
  const shutdown = new AbortController();

  function hasSavedPairing() {
    return (saved ??= fileModifiedAt(pairingFile).then((time) => time !== null));
  }

  async function existingExtensionPath() {
    try {
      return (await isLocalRegularFile(targetManifest)) ? extensionDir : undefined;
    } catch {
      return undefined;
    }
  }

  function syncExtension() {
    if (shutdown.signal.aborted) return Promise.resolve(undefined);
    const inFlight = (extensionSync ??= (async () => {
      const sourceMtime = sourceManifest
        ? ((await fileModifiedAt(sourceManifest))?.getTime() ?? null)
        : null;
      if (
        syncedExtension &&
        syncedExtension.sourceManifestMtimeMs === sourceMtime &&
        (await isLocalRegularFile(targetManifest))
      ) {
        return syncedExtension.path;
      }
      const synced = await syncBundledExtension(extensionSourceDir, extensionDir);
      syncedExtension = synced ? { path: synced, sourceManifestMtimeMs: sourceMtime } : undefined;
      return synced;
    })()
      .catch(async (error) => {
        ports.maintenanceError?.(error);
        return existingExtensionPath();
      })
      .finally(() => {
        if (extensionSync === inFlight) extensionSync = undefined;
      }));
    return inFlight;
  }

  function open() {
    if (shutdown.signal.aborted) return Promise.resolve(undefined);
    return (loading ??= load()
      .then((plugin) => {
        if (!shutdown.signal.aborted) backend = plugin.open(root, ports, pairingFile);
        return backend;
      })
      .catch((error) => {
        loading = undefined;
        ports.maintenanceError?.(error);
        return undefined;
      }));
  }

  // Gateway drains outstanding requests on shutdown. Release browser-only callers even
  // when an OS operation cannot be cancelled, without dispatching a delayed mutation.
  async function request<T>(run: (connection: BrowserBackend) => Promise<T>) {
    const signal = AbortSignal.any([shutdown.signal, AbortSignal.timeout(browserRequestTimeoutMs)]);
    const connection = await waitForBrowser(signal, open);
    if (!connection || signal.aborted)
      throw new ApplicationError('unavailable', 'Browser connection unavailable');
    try {
      return await waitForBrowser(signal, () => run(connection));
    } catch (error) {
      if (signal.aborted)
        throw new ApplicationError(
          'unknown_outcome',
          'Browser operation interrupted; check its outcome before retrying',
        );
      throw error;
    }
  }

  return {
    paired(ctx: RequestContext) {
      if (shutdown.signal.aborted) return false;
      try {
        return backend?.paired(ctx) ?? false;
      } catch (error) {
        ports.maintenanceError?.(error);
        return false;
      }
    },
    invoke: (ctx: RequestContext, call: ToolInvocation) =>
      request((connection) => connection.invoke(ctx, call)),
    async state(ctx: RequestContext) {
      const signal = AbortSignal.any([shutdown.signal, AbortSignal.timeout(3000)]);
      // Isolate extension folder sync so a slow filesystem scan never fails pairing status reads.
      const extensionPathPromise = waitForBrowser(
        AbortSignal.any([shutdown.signal, AbortSignal.timeout(2500)]),
        syncExtension,
      ).catch(async (error) => {
        if (!shutdown.signal.aborted) ports.maintenanceError?.(error);
        return existingExtensionPath();
      });
      const connection = await waitForBrowser(signal, open);
      const base = connection
        ? await waitForBrowser(signal, () => connection.state(ctx))
        : { available: false, waiting: false, ready: false, connected: false };
      const extensionPath = await extensionPathPromise;
      return extensionPath ? { ...base, extensionPath } : base;
    },
    issue: (ctx: RequestContext, bearer: string, language: 'en' | 'zh-CN') =>
      request(async (connection) => {
        await syncExtension();
        return connection.issue(ctx, bearer, language);
      }),
    revoke: (ctx: RequestContext, repair?: boolean) =>
      request((connection) => connection.revoke(ctx, repair)),
    async restore() {
      if (await hasSavedPairing()) {
        await syncExtension();
        await (await open())?.restore();
      }
    },
    async close() {
      shutdown.abort();
      if (backend) {
        const connection = backend;
        try {
          await waitForBrowser(AbortSignal.timeout(2000), () => connection.close());
        } catch (error) {
          ports.maintenanceError?.(error);
        }
      }
    },
  };
}

export const localBrowser = {
  id: 'hi-harness-chrome',
  toolName: 'get_browser_state',
  open: openBrowserConnection,
};

export function configureBrowserPlugin(
  registration: PluginRegistration,
  _root: string,
  services: {
    browserConnection?():
      | {
          paired(ctx: RequestContext): boolean;
          invoke(ctx: RequestContext, call: ToolInvocation): Promise<JsonValue>;
        }
      | undefined;
  },
): PluginRegistration {
  if (registration.definition.manifest.id !== localBrowser.id) return registration;
  return {
    ...registration,
    definition: {
      ...registration.definition,
      async create(api) {
        // Other tools share this activation path. The reviewed catalog already holds
        // the browser schema; loading the optional backend belongs to the connection.
        const tool = registration.definition.tools?.find((t) => t.name === localBrowser.toolName);
        if (!tool) return;
        api.tools.register(
          tool,
          (call) => {
            const connection = services.browserConnection?.();
            if (!connection) throw new ApplicationError('forbidden', 'Pairing required');
            return connection.invoke(api.request, call);
          },
          async () => services.browserConnection?.()?.paired(api.request) ?? false,
        );
      },
    },
  };
}
