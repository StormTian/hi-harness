import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  ApplicationError,
  runtimeKinds,
  type RequestContext,
  type SidechatSummary,
  type ToolDefinition,
  type ToolService,
} from '@hi-harness/contracts';
import type { ChatService } from '@hi-harness/conversations';

export interface SidechatDispatchDeps {
  historySources: ChatService['historySources'];
  createDraft: ChatService['createHistoryDraft'];
  rename(context: RequestContext, conversationId: string, name: string): Promise<void>;
  mainConversation: ChatService['mainConversation'];
  getSnapshot?(
    context: RequestContext,
    conversationId: string,
  ): Promise<{
    status: string;
    messages: readonly { role: 'user' | 'assistant'; text: string }[];
  } | null>;
  notifyMainOnComplete?(
    context: RequestContext,
    input: {
      sidechatId: string;
      title: string;
      harness: string;
      status: string;
      replyText: string;
    },
  ): Promise<void>;
  /** Optional poll interval override for tests; defaults to adaptive 2s → 5s → 15s backoff. */
  pollIntervalMs?: number;
  append(
    context: RequestContext,
    input: { conversationId: string; clientMessageId: string; text: string },
    permission: import('@hi-harness/contracts').RuntimePermission | null,
  ): Promise<unknown>;
  sidechats(
    context: RequestContext,
    page: { limit: number },
  ): Promise<{
    sessions: readonly SidechatSummary[];
  }>;
}

const TERMINAL_WORKER_STATUSES = new Set([
  'idle',
  'completed',
  'succeeded',
  'failed',
  'cancelled',
  'error',
]);

const dispatchInput = z.strictObject({
  harness: z.enum(runtimeKinds).optional().describe('Preferred worker harness. Defaults to Codex.'),
  title: z.string().trim().min(1).max(120).describe('Short title for the Sidechat sidebar.'),
  prompt: z.string().trim().min(1).max(32_000).describe('Concrete instructions for the worker.'),
});
const listInput = z.strictObject({
  limit: z.number().int().optional().describe('Maximum threads to return (default 15, max 30).'),
});

const definitions: ToolDefinition[] = [
  {
    name: 'sidechat_dispatch',
    description:
      'Start a task in a dedicated Sidechat. If the requested harness is unavailable, the first configured sidechat harness is used. The receipt identifies the actual harness and conversation. Use sidechat_list to check progress.',
    inputSchema: z.toJSONSchema(dispatchInput, {
      target: 'draft-7',
    }) as ToolDefinition['inputSchema'],
  },
  {
    name: 'sidechat_list',
    description: 'List recent sidechat workers with their status and available activity details.',
    inputSchema: z.toJSONSchema(listInput, { target: 'draft-7' }) as ToolDefinition['inputSchema'],
  },
];

export function createSidechatDispatchToolService(deps: SidechatDispatchDeps): ToolService {
  return {
    async list() {
      return definitions;
    },
    async invoke(context, invocation) {
      const { name, callId, input } = invocation;
      if (name === 'sidechat_list') {
        const parsed = listInput.safeParse(input ?? {});
        if (!parsed.success)
          throw new ApplicationError('invalid_request', 'Expected an integer limit');
        const limit = Math.min(Math.max(parsed.data.limit ?? 15, 1), 30);
        const ws = await deps.sidechats(context, { limit });
        const threads = ws.sessions
          .filter((s) => !s.archived && !s.external)
          .slice(0, limit)
          .map((s) => ({
            conversationId: s.conversationId,
            title: s.title,
            harness: s.runtimeKind ?? s.sourceLabel ?? 'unknown',
            sourceLabel: s.sourceLabel ?? null,
            external: Boolean(s.external),
            repo: s.repo ?? null,
            branch: s.branch ?? null,
            status: s.status ?? 'done',
            toolCount: s.toolCount ?? null,
            patchedFileCount: s.patchedFileCount ?? null,
            summaryLine: s.summaryLine ?? null,
            createdAt: s.createdAt,
          }));
        return { callId, isError: false, output: { count: threads.length, threads } };
      }

      if (name !== 'sidechat_dispatch')
        throw new ApplicationError('not_found', `Unknown tool: ${name}`);
      const parsed = dispatchInput.safeParse(input);
      if (!parsed.success) {
        throw new ApplicationError(
          'invalid_request',
          'Expected a title (1–120 characters), a prompt (1–32000 characters) and an optional harness.',
        );
      }
      const { harness: requestedHarness = 'codex', title, prompt } = parsed.data;
      // Only these profiles are authorized for createHistoryDraft and visible in sidechats().
      const sources = await deps.historySources(context);
      const profile = sources.find((s) => s.kind === requestedHarness) ?? sources[0];
      if (!profile) {
        throw new ApplicationError(
          'unavailable',
          `No sidechat runtime available for "${requestedHarness}". Connect a harness in Settings → Runtime.`,
        );
      }

      const { origin } = invocation;
      if (
        origin?.permission === undefined ||
        origin.runId !== invocation.runId ||
        origin.conversationId !== (await deps.mainConversation(context)).conversationId
      )
        throw new ApplicationError('unavailable', 'Dispatch requires a verified Main Chat run');
      const { conversationId, permission } = await deps.createDraft(
        context,
        profile.profileId,
        randomUUID(),
        origin.permission,
      );
      if (permission !== (origin.permission ?? undefined) && permission !== 'ask')
        throw new ApplicationError('unavailable', 'Worker permission was not confirmed');
      await deps.rename(context, conversationId, title);
      // Wait for durable queue acceptance. Execution continues independently of Main Chat.
      await deps.append(
        context,
        { conversationId, clientMessageId: randomUUID(), text: prompt },
        permission ?? null,
      );
      // Watch dispatched worker completion until terminal delivery to Main Chat is acknowledged.
      // Never drop long-running (>10m) workers; back off polling cadence gracefully while active.
      if (deps.getSnapshot && deps.notifyMainOnComplete) {
        const getSnapshot = deps.getSnapshot;
        const notifyMain = deps.notifyMainOnComplete;
        const startedAt = Date.now();
        let delivered = false;
        let inFlight = false;
        let timer: ReturnType<typeof setTimeout> | undefined;

        const nextDelayMs = () => {
          if (deps.pollIntervalMs !== undefined) return deps.pollIntervalMs;
          const elapsed = Date.now() - startedAt;
          if (elapsed < 2 * 60_000) return 2_000;
          if (elapsed < 15 * 60_000) return 5_000;
          return 15_000;
        };

        const scheduleNext = () => {
          if (delivered) return;
          timer = setTimeout(() => void check(), nextDelayMs());
          timer.unref?.();
        };

        const check = async () => {
          if (delivered || inFlight) return;
          inFlight = true;
          try {
            const snap = await getSnapshot(context, conversationId);
            if (!snap) {
              scheduleNext();
              return;
            }
            if (!TERMINAL_WORKER_STATUSES.has(snap.status)) {
              scheduleNext();
              return;
            }
            const lastReply =
              [...snap.messages].reverse().find((m) => m.role === 'assistant' && m.text.trim())
                ?.text ?? '';
            await notifyMain(context, {
              sidechatId: conversationId,
              title,
              harness: profile.kind,
              status: snap.status,
              replyText: lastReply.slice(0, 4000),
            });
            delivered = true;
            if (timer) clearTimeout(timer);
          } catch {
            // Transient snapshot or delivery error: keep watching until terminal delivery succeeds.
            scheduleNext();
          } finally {
            inFlight = false;
          }
        };

        scheduleNext();
      }
      return {
        callId,
        isError: false,
        output: {
          ok: true,
          conversationId,
          title,
          harness: profile.kind,
          requestedHarness,
          actualHarness: profile.kind,
          permission: permission ?? null,
          ...(permission && permission !== origin.permission ? { permissionFallback: 'ask' } : {}),
          status: 'running',
          message:
            profile.kind === requestedHarness
              ? `Dispatched to ${profile.kind}. Track progress in the Sidechat sidebar.`
              : `Requested ${requestedHarness} was unavailable. Dispatched to ${profile.kind} instead.`,
        },
      };
    },
  };
}
