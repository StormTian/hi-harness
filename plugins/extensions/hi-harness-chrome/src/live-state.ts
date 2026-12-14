import { randomBytes, randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  ApplicationError,
  type JsonValue,
  type RequestContext,
  type ToolService,
  type ToolOrigin,
} from '@hi-harness/contracts';
import { activeTab, operationRoute, stateReply, type BrowserIdentity } from './browser-state.js';
import { retainPage } from './snapshots.js';

import { blockId, inputSchema, browserToolDefinition } from './definition.js';
const blockReply = z.object({
  status: z.literal('available'),
  tab: activeTab,
  blocks: z.array(z.object({ id: blockId, text: z.string().max(8000) })).max(20),
  nextOffset: z.number().int().nonnegative().optional(),
  truncated: z.boolean().optional(),
});
const previewReply = z.object({
  status: z.literal('previewed'),
  count: z.number().int().positive().max(20),
  truncated: z.boolean().optional(),
  tab: activeTab,
});
const restoreReply = z.object({ status: z.literal('restored'), tab: activeTab });
interface Connection {
  scope: string;
  browser: BrowserIdentity;
  ask: (data: unknown) => Promise<void>;
}
type PageTarget = {
  browserId: string;
  windowId: number;
  expectedTabId: number;
  documentId: string;
  url: string;
};
type Peer = Connection & { pages: Map<string, { conversationId: string; target: PageTarget }> };

function rememberPage(peer: Peer, conversationId: string, target: PageTarget) {
  for (const [ref, saved] of peer.pages) {
    if (
      saved.conversationId === conversationId &&
      saved.target.documentId === target.documentId &&
      saved.target.windowId === target.windowId &&
      saved.target.expectedTabId === target.expectedTabId &&
      saved.target.url === target.url
    ) {
      peer.pages.delete(ref);
      peer.pages.set(ref, saved);
      return ref;
    }
  }
  const ref = 'page:' + randomBytes(8).toString('hex');
  peer.pages.set(ref, { conversationId, target });
  if (peer.pages.size > 32) peer.pages.delete(peer.pages.keys().next().value!);
  return ref;
}
interface Pending {
  connection: Connection;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
}
export function createLiveBrowserState(
  key: (ctx: RequestContext) => string,
  workspace: (ctx: RequestContext) => Promise<string>,
  paired: (ctx: RequestContext) => boolean,
  allowedConversation: (ctx: RequestContext, conversationId: string) => Promise<boolean>,
  forwardToMain: (ctx: RequestContext, origin: ToolOrigin) => Promise<JsonValue>,
) {
  const connections = new Map<string, Peer>(),
    pending = new Map<string, Pending>();
  function remove(id: string, connection: Connection) {
    if (connections.get(id) === connection) connections.delete(id);
    for (const call of pending.values())
      if (call.connection === connection) call.reject(new Error('browser_offline'));
  }
  function attach(id: string, transport: Connection, signal: AbortSignal) {
    const connection: Peer = { ...transport, pages: new Map() };
    const prior = connections.get(id);
    if (prior) remove(id, prior);
    connections.set(id, connection);
    return new Promise<void>((done) => {
      const close = () => {
        remove(id, connection);
        done();
      };
      if (signal.aborted) close();
      else signal.addEventListener('abort', close, { once: true });
    });
  }
  async function exchange(connection: Connection, data: object, timeout: number) {
    const requestId = randomUUID();
    let timer: ReturnType<typeof setTimeout>;
    try {
      return await new Promise<unknown>((resolve, reject) => {
        pending.set(requestId, { connection, resolve, reject });
        timer = setTimeout(() => reject(new Error('browser_timeout')), timeout);
        void connection.ask({ requestId, ...data }).catch(reject);
      });
    } finally {
      clearTimeout(timer!);
      pending.delete(requestId);
    }
  }
  const tools: ToolService = {
    list: async (ctx, _runId, catalog) =>
      catalog === 'registered' || paired(ctx) ? [browserToolDefinition] : [],
    async invoke(ctx, call) {
      const result = (output: JsonValue, isError = false) => ({
        callId: call.callId,
        output,
        isError,
      });
      if (!paired(ctx))
        return result(
          {
            error: 'browser_not_connected',
            hint: 'Install hi harness for Chrome and connect it to this agent.',
          },
          true,
        );
      if (
        !call.origin ||
        call.origin.freshBackground ||
        !(await allowedConversation(ctx, call.origin.conversationId))
      )
        return result({ error: 'conversation_required' }, true);
      const args = inputSchema.safeParse(call.input);
      if (!args.success) return result({ error: 'invalid_request' }, true);
      const input = args.data;
      // Codex resumes with its original tool declaration. A tool-issued document handle
      // travels in the existing documentId field; the browser still receives its real ID.
      const pageRef = input.documentId?.startsWith('page:') ? input.documentId : undefined;
      const operation = input.operation ?? 'read';
      if (
        pageRef &&
        (!/^page:[0-9a-f]{16}$/.test(pageRef) ||
          !['read_blocks', 'preview', 'restore'].includes(operation))
      )
        return result(
          {
            error: 'invalid_request',
            hint: 'Copy target.documentId from read_blocks for preview, restore or the next batch.',
          },
          true,
        );
      const pinned = Boolean(
        input.browserId &&
          input.documentId &&
          input.url &&
          input.windowId !== undefined &&
          input.expectedTabId !== undefined,
      );
      if (
        (operation === 'preview' || operation === 'restore' || input.offset) &&
        !pinned &&
        !pageRef
      )
        return result(
          {
            error: 'invalid_request',
            hint: 'Copy the target from read_blocks for preview or restore. For another batch, use nextRead as the full tool input.',
          },
          true,
        );
      if (
        (operation === 'preview') !== Boolean(input.edits) ||
        (operation !== 'read_blocks' && input.offset !== undefined) ||
        (operation !== 'read' && input.includeContent !== undefined) ||
        (input.edits &&
          (new Set(input.edits.map((e) => e.id)).size !== input.edits.length ||
            input.edits.reduce((n, e) => n + e.text.length, 0) > 32000))
      )
        return result({ error: 'invalid_request' }, true);
      if (operation === 'send_to_main') {
        if (Object.keys(input).some((k) => k !== 'operation'))
          return result({ error: 'invalid_request' }, true);
        return result(await forwardToMain(ctx, call.origin));
      }
      const scope = key(ctx);
      const peers = [...connections].filter(([, peer]) => peer.scope === scope);
      const conversationId = call.origin.conversationId;
      const choice = pageRef
        ? peers.find(([, peer]) => peer.pages.get(pageRef)?.conversationId === conversationId)
        : input.browserId
          ? peers.find(([id]) => id === input.browserId)
          : peers.length === 1
            ? peers[0]
            : undefined;
      if (!choice) {
        if (pageRef)
          return result({
            status: 'page_reference_expired',
            hint: 'Call read_blocks on the intended page again before continuing.',
          });
        if (!input.browserId && peers.length > 1)
          return result({
            status: 'choose_browser',
            browsers: peers.map(([browserId, p]) => ({
              browserId,
              name: p.browser.name,
              pid: p.browser.pid ?? null,
              bundleId: p.browser.bundleId ?? null,
            })),
          });
        return result({
          status: 'browser_offline',
          hint: 'Open the browser with the paired extension or reconnect it.',
        });
      }
      const [browserId, connection] = choice;
      if (pageRef) {
        const saved = connection.pages.get(pageRef)!.target;
        // Older tool descriptions also suggest supplying the raw pin. Honour it only if it agrees.
        const pins = ['browserId', 'windowId', 'expectedTabId', 'url'] as const;
        if (pins.some((key) => input[key] !== undefined && input[key] !== saved[key]))
          return result({ status: 'page_changed' });
        Object.assign(input, saved);
      }
      try {
        const response = await exchange(
          connection,
          {
            ...input,
            operation,
            includeContent: !!input.includeContent,
          },
          12000,
        );
        const base = {
          browserId,
          browser: {
            name: connection.browser.name,
            pid: connection.browser.pid ?? null,
            bundleId: connection.browser.bundleId ?? null,
          },
          operation: operationRoute(connection.browser, call.origin.runtimeKind),
        };
        const unavailable = z
          .object({ status: z.enum(['no_accessible_page', 'page_changed', 'capture_unavailable']) })
          .safeParse(response);
        if (unavailable.success)
          return result({ browserId, browser: base.browser, ...unavailable.data });
        if (operation !== 'read' && operation !== 'read_viewport') {
          const parsed =
            operation === 'read_blocks'
              ? blockReply.parse(response)
              : operation === 'preview'
                ? previewReply.parse(response)
                : restoreReply.parse(response);
          if (
            !parsed.tab.documentId ||
            (input.documentId && input.documentId !== parsed.tab.documentId) ||
            (input.url && input.url !== parsed.tab.url) ||
            (input.windowId !== undefined && input.windowId !== parsed.tab.windowId) ||
            (input.expectedTabId !== undefined && input.expectedTabId !== parsed.tab.tabId)
          )
            return result({ status: 'page_changed' });
          const { title, url, documentId, windowId, tabId } = parsed.tab;
          const location = pageRef
            ? {}
            : { tab: { title, url, documentId, windowId: windowId ?? null, tabId: tabId ?? null } };
          const coverage =
            'truncated' in parsed && parsed.truncated
              ? {
                  truncated: true,
                  warning:
                    'One or more source paragraphs exceeded 8,000 characters and were skipped. Tell the user the in-page translation is partial.',
                }
              : {};
          if (!('blocks' in parsed))
            return result({
              browserId,
              ...location,
              status: parsed.status,
              ...coverage,
              ...('count' in parsed && { count: parsed.count }),
            });
          if (windowId === undefined || tabId === undefined)
            return result({ status: 'capture_unavailable' });
          const ref =
            pageRef ??
            rememberPage(connection, conversationId, {
              browserId,
              url,
              documentId,
              windowId,
              expectedTabId: tabId,
            });
          return result({
            browserId,
            ...location,
            status: parsed.status,
            ...coverage,
            target: { documentId: ref },
            nextOffset: parsed.nextOffset ?? null,
            nextRead:
              parsed.nextOffset === undefined
                ? null
                : { operation: 'read_blocks', documentId: ref, offset: parsed.nextOffset },
            hint: [
              parsed.blocks.length
                ? `For translation, call preview now with target.documentId and only these ${parsed.blocks.length} edits. Submit earlier batches separately (20 edits maximum per call).`
                : 'This batch has no translatable blocks.',
              parsed.nextOffset === undefined
                ? 'This is the last batch of eligible text.'
                : 'Then pass nextRead verbatim to read the next batch.',
            ].join(' '),
            blocks: parsed.blocks,
          });
        }
        const page = stateReply.parse(response);
        const captured =
          operation === 'read_viewport'
            ? page.viewport
            : input.includeContent
              ? page.snapshot
              : undefined;
        if ((operation === 'read_viewport' || input.includeContent) && !captured)
          return result({ browserId, browser: base.browser, status: 'capture_unavailable' });
        const data: Record<string, JsonValue> = {
          ...base,
          status: 'available',
          tab: {
            ...page.tab,
            tabId: page.tab.tabId ?? null,
            windowId: page.tab.windowId ?? null,
            windowFocused: page.tab.windowFocused ?? null,
            documentId: page.tab.documentId ?? null,
          },
        };
        if (input.includeContent && page.snapshot)
          data.snapshotFile = await retainPage(await workspace(ctx), page.tab, page.snapshot);
        if (captured) {
          Object.assign(data, {
            capturedAt: captured.at,
            viewport: captured.viewportText,
            scrollY: captured.scrollY,
            viewportWidth: captured.width,
            viewportHeight: captured.height,
            truncated: captured.truncated,
            ...(page.selection ? { selection: page.selection } : {}),
          });
        }
        return result(data);
      } catch (e) {
        return result(
          {
            error:
              e instanceof Error && ['browser_timeout', 'browser_offline'].includes(e.message)
                ? e.message
                : 'browser_state_unavailable',
          },
          true,
        );
      }
    },
  };
  return {
    definition: browserToolDefinition,
    paired,
    tools,
    attach,
    reply(scope: string, browserId: string, data: unknown) {
      const v = z.object({ requestId: z.string().uuid(), value: z.unknown() }).parse(data);
      const p = pending.get(v.requestId);
      if (!p || p.connection !== connections.get(browserId) || p.connection.scope !== scope)
        throw new ApplicationError('forbidden', 'Expired or mismatched browser query');
      p.resolve(v.value);
      return { accepted: true };
    },
  };
}
