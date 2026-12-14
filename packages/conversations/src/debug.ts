import { createHash, randomUUID } from 'node:crypto';
import {
  ApplicationError,
  dataScopeKey,
  type JsonValue,
  type RequestContext,
} from '@hi-harness/contracts';
import type { StorageService } from '@hi-harness/storage';
import type {
  ConversationContextPort,
  ConversationExecutionPort,
  ConversationRunRequest,
  ConversationRunUpdate,
} from './ports.js';

interface DebugRun {
  requestHash: string;
  request: ConversationRunRequest;
  update: ConversationRunUpdate;
  readyAt: number;
}
/** Development fixture only: no model, tools, or real runtime are invoked. */
export function createDebugExecution(
  storage: StorageService,
  delayMs = 900,
): ConversationExecutionPort {
  const collection = (_context: RequestContext) => 'debug_execution_v1';
  async function observe(context: RequestContext, runId: string, cancel: boolean) {
    return storage.transaction(context, async (tx) => {
      const row = await tx.get(collection(context), runId);
      if (!row) throw new ApplicationError('not_found', 'Debug run not found');
      const run = row.value as unknown as DebugRun;
      if (run.update.state === 'running' && (cancel || Date.now() >= run.readyAt)) {
        run.update = {
          ...run.update,
          resultId: randomUUID(),
          state: cancel ? 'cancelled' : 'succeeded',
          outputs: cancel
            ? []
            : [
                {
                  outputItemId: 'reply',
                  text: '[DEBUG ECHO · 未调用真实模型]\n' + run.request.context.instruction,
                },
              ],
        };
        await tx.put(collection(context), {
          id: runId,
          expectedRevision: row.revision,
          value: run as unknown as JsonValue,
        });
      }
      return run.update;
    });
  }
  return {
    async submit(context, request) {
      if (dataScopeKey(request.context.scope) !== dataScopeKey(context.scope))
        throw new ApplicationError('forbidden', 'Execution context scope mismatch');
      return storage.transaction(context, async (tx) => {
        const hash = createHash('sha256').update(JSON.stringify(request)).digest('hex');
        const key = 'request:' + request.requestKey;
        const existing = await tx.get(collection(context), key);
        if (existing) {
          const run = (await tx.get(collection(context), String(existing.value)))!
            .value as unknown as DebugRun;
          if (run.requestHash !== hash)
            throw new ApplicationError('conflict', 'Execution request key reused');
          return run.update;
        }
        const update: ConversationRunUpdate = {
          scope: structuredClone(context.scope),
          resultId: randomUUID(),
          runId: randomUUID(),
          attemptId: randomUUID(),
          owner: request.owner,
          state: 'running',
          outputs: [],
          binding: {
            ...(request.binding ?? { bindingId: randomUUID(), sessionEpoch: 1 }),
            acceptedThroughSeq: request.context.inputVersions['throughSeq'] ?? 0,
          },
        };
        const run: DebugRun = { requestHash: hash, request, update, readyAt: Date.now() + delayMs };
        await tx.put(collection(context), {
          id: update.runId,
          expectedRevision: null,
          value: run as unknown as JsonValue,
        });
        await tx.put(collection(context), { id: key, expectedRevision: null, value: update.runId });
        return update;
      });
    },
    reconcile: (context, runId) => observe(context, runId, false),
    cancel: (context, runId) => observe(context, runId, true),
  };
}

export const debugContext: ConversationContextPort = {
  async compile(context, input) {
    return {
      scope: structuredClone(context.scope),
      contextId: randomUUID(),
      owner: { kind: 'conversation', conversationId: input.conversation.conversationId },
      checkpointVersion: 0,
      promptRef: { id: 'conversation.main', version: '0.1.0' },
      instruction: input.trigger.text,
      sourceRefs: input.messages.map((message) => message.messageId),
      inputVersions: { throughSeq: input.trigger.seq },
      tokenBudget: 4096,
    };
  },
};
